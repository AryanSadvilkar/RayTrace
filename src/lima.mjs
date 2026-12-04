// Lima, which runs the Linux VM local sandboxes live in, and the checks made
// before one is created (`raytrace sandbox create --local`, `raytrace doctor`).
//
// A Lima the user installed is used when it is recent enough. Otherwise
// RayTrace downloads Lima's own release for this OS and CPU into
// ~/.raytrace/lima/<version>, after asking: no admin rights, nothing outside
// that folder. The archive is checked against the checksum pinned here, not
// one fetched beside it, so a changed release is refused. Lima keeps its VMs
// in ~/.lima either way.
//
// What cannot be downloaded is named with the command that installs it: QEMU
// on Linux (and on macOS before 13.5) comes from the system's package manager.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { totalmem } from 'node:os';
import { join } from 'node:path';
import { paths } from './paths.mjs';
import { portInUse } from './proxy-process.mjs';
import { findWslDistro, windowsWslAdvice, wslExec } from './windows-wsl.mjs';

export const LIMA_VERSION = '2.2.1';
// Lima's release archives for each host, and their SHA-256 from the release's SHA256SUMS.
const RELEASES = {
  'darwin-arm64': ['Darwin-arm64', '9e9eacce88f37e185c346bad73aa6136f738d8cdf8c3bb23cd42b071824bc66e'],
  'darwin-x64': ['Darwin-x86_64', '6b776e4bc41f358e6ee01fefcc78e2eb26f11635a0fcff632234af77a566c6c4'],
  'linux-arm64': ['Linux-aarch64', 'fbcf4d127936666aa2cf6013b663c250431f2a59394757b404070f8d6a160e10'],
  'linux-x64': ['Linux-x86_64', 'b391ac7fcac2b2a5a1628107756463188ded4d18d3104a40a66a8bb6fec01bcb'],
};
// The oldest Lima of the user's own that is used; an older one is left alone and the managed one used.
const MINIMUM = [2, 0];
const MANAGED = join(paths.home, 'lima', LIMA_VERSION);
const MANAGED_LIMACTL = join(MANAGED, 'bin', 'limactl');
// What the sandbox VM forwards to this machine: the evidence viewer.
const VIEWER_PORT = 8798;

function version(binary) {
  const result = spawnSync(binary, ['--version'], { encoding: 'utf8' });
  if (result.error || result.status !== 0) return null;
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(result.stdout);
  return match ? match.slice(1).map(Number) : null;
}
const atLeast = (have, want) => have[0] > want[0] || (have[0] === want[0] && have[1] >= want[1]);
const onPath = (name) => !spawnSync(process.platform === 'win32' ? 'where' : 'which', [name], { stdio: 'ignore' }).status;

/** The limactl to run, and where it came from; null when there is none yet. */
export function findLima() {
  const own = version('limactl');
  if (own && atLeast(own, MINIMUM)) return { binary: 'limactl', version: own.join('.'), source: 'installed' };
  if (existsSync(MANAGED_LIMACTL) && version(MANAGED_LIMACTL)) return { binary: MANAGED_LIMACTL, version: LIMA_VERSION, source: 'managed', old: own?.join('.') };
  return own ? { binary: null, old: own.join('.') } : null;
}

export const canDownload = () => Boolean(RELEASES[`${process.platform}-${process.arch}`]);
/** Reads a Lima archive and reports interrupted downloads clearly. */
export async function readLimaArchive(response) {
  try {
    return Buffer.from(await response.arrayBuffer());
  } catch (error) {
    throw new Error(
      `Could not download Lima (${error.message}). Check your connection, or install Lima yourself: https://lima-vm.io/docs/installation/`,
      { cause: error },
    );
  }
}

/** Lima's release for this machine, downloaded, checked and unpacked into ~/.raytrace/lima. */
export async function downloadLima(say) {
  const [name, sha256] = RELEASES[`${process.platform}-${process.arch}`];
  const url = `https://github.com/lima-vm/lima/releases/download/v${LIMA_VERSION}/lima-${LIMA_VERSION}-${name}.tar.gz`;
  say(`Downloading Lima ${LIMA_VERSION} for ${name}...`);
  let response;
  try { response = await fetch(url, { signal: AbortSignal.timeout(300_000) }); } catch (error) {
    throw new Error(`Could not download Lima (${error.message}). Check your connection, or install Lima yourself: https://lima-vm.io/docs/installation/`);
  }
  if (!response.ok) throw new Error(`Could not download Lima: HTTP ${response.status} from ${url}`);
    const archive = await readLimaArchive(response);
  if (createHash('sha256').update(archive).digest('hex') !== sha256) {
    throw new Error(`The Lima download did not match its pinned checksum, so it was not used. Install Lima yourself: https://lima-vm.io/docs/installation/`);
  }
  // Unpacked beside the final folder and moved over, so a half-unpacked one is never used.
  const staging = `${MANAGED}.partial`;
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });
  const file = join(staging, 'lima.tar.gz');
  writeFileSync(file, archive);
  const unpacked = spawnSync('tar', ['-xzf', file, '-C', staging], { encoding: 'utf8' });
  if (unpacked.status !== 0) throw new Error(`Could not unpack Lima: ${unpacked.stderr || unpacked.error?.message}`);
  rmSync(file);
  rmSync(MANAGED, { recursive: true, force: true });
  renameSync(staging, MANAGED);
  if (!version(MANAGED_LIMACTL)) throw new Error(`The downloaded Lima does not run on this machine (${MANAGED_LIMACTL}).`);
  say(`Lima ${LIMA_VERSION} is in ${MANAGED}`);
  return { binary: MANAGED_LIMACTL, version: LIMA_VERSION, source: 'managed' };
}

function macVersion() {
  const shown = spawnSync('sw_vers', ['-productVersion'], { encoding: 'utf8' }).stdout?.trim() ?? '';
  return shown.split('.').map(Number);
}
const qemu = () => (process.arch === 'arm64' ? 'qemu-system-aarch64' : 'qemu-system-x86_64');

/**
 * What stands between this machine and a local sandbox, as rows of
 * {ok: true | false | null (a warning), label, detail, fix?}. Lima itself is
 * reported, not fetched: create offers the download.
 */
/** What the VM's firewall leaves a sandbox able to reach beyond the bridge
 * (:8799). Lima maps its host address to this machine's localhost, so these
 * rules are all that keeps a sandbox off the proxy. */
export function sandboxReach(rules) {
  const lines = rules.split('\n').filter((line) => line.includes('-i br-raytace'));
  if (!lines.some((line) => line.includes('-d 192.168.0.0/16') && line.includes('-j REJECT'))) return ['every local port'];
  return lines.filter((line) => line.includes('-j ACCEPT') && !line.includes('--dport 8799')).map((line) => line.match(/--dport (\d+)/)?.[1] ?? 'every local port');
}

export async function checks({
  vmRunning = false,
  runInVm = null,
  platform = process.platform,
  findWsl = findWslDistro,
  wslAdvice = windowsWslAdvice,
  runWsl = wslExec,
  checkPort = portInUse,
} = {}) {
  const rows = [];
  const row = (ok, label, detail, fix) => rows.push({ ok, label, detail, fix });
  const wslDistro = platform === 'win32' ? findWsl() : null;

  if (platform === 'win32') {
    if (wslDistro) {
      row(true, 'platform', `Windows (WSL2 via ${wslDistro})`);
      row(true, 'wsl2', `distribution "${wslDistro}" ready`);
      try {
        const py = runWsl(wslDistro, ['python3', '--version'], { check: false });
        if (py?.status === 0) {
          row(true, 'python3 (in WSL2)', String(py.stdout ?? '').trim().split(/\r?\n/)[0] || 'installed');
        } else {
          row(false, 'python3 (in WSL2)', 'not installed in WSL2',
            `wsl -d ${wslDistro} -u root -- apt-get update && wsl -d ${wslDistro} -u root -- apt-get install -y python3`);
        }

        const dockerBin = runWsl(wslDistro, ['sh', '-c', 'command -v docker'], { check: false });
        if (dockerBin?.status !== 0) {
          row(false, 'docker (in WSL2)', 'not installed in WSL2',
            `wsl -d ${wslDistro} -u root -- apt-get update && wsl -d ${wslDistro} -u root -- apt-get install -y docker.io (or enable Docker Desktop WSL2 integration for ${wslDistro})`);
        } else if (!vmRunning) {
          const dockerInfo = runWsl(wslDistro, ['docker', 'info', '--format', '{{json .Runtimes}}'], { check: false });
          if (dockerInfo?.status === 0) {
            row(true, 'docker (in WSL2)', 'responding');
          } else {
            row(false, 'docker (in WSL2)', 'installed, but daemon is not running',
              `wsl -d ${wslDistro} -u root -- systemctl start docker (or start Docker Desktop)`);
          }
        }

        const initProc = runWsl(wslDistro, ['ps', '-p', '1', '-o', 'comm='], { check: false });
        if (initProc?.status === 0) {
          const initName = String(initProc.stdout ?? '').trim();
          if (initName === 'systemd') row(true, 'systemd (in WSL2)', 'running as PID 1');
          else if (initName) {
            row(false, 'systemd (in WSL2)', `PID 1 is "${initName}", not systemd`,
              `add [boot]\\nsystemd=true to /etc/wsl.conf inside ${wslDistro}, then run: wsl --shutdown`);
          }
        }
      } catch (err) {
        row(false, 'wsl2', `could not run diagnostics in "${wslDistro}": ${err.message}`,
          `wsl --status; ensure distribution "${wslDistro}" starts cleanly`);
      }
    } else {
      const wsl = wslAdvice();
      row(false, 'platform', 'Native Windows cannot run the local sandbox VM; use a WSL2 Linux distribution or a cloud sandbox.', wsl.fix);
      row(null, 'wsl', wsl.detail, wsl.fix);
    }
  } else if (platform !== 'darwin' && platform !== 'linux') {
    row(false, 'platform', `${platform} is not supported for local sandboxes`);
  }

  if (!wslDistro) {
    const lima = findLima();
    if (lima?.binary) row(true, 'lima', `${lima.version} (${lima.source === 'managed' ? `downloaded by RayTrace, ${MANAGED}` : 'installed'})`);
    else if (canDownload()) {
      row(null, 'lima', `${lima?.old ? `${lima.old} is older than ${MINIMUM.join('.')}` : 'not installed'}; RayTrace downloads Lima ${LIMA_VERSION} on the first \`raytrace sandbox create --local\``);
    } else {
      row(false, 'lima', lima?.old ? `${lima.old} is older than ${MINIMUM.join('.')}` : 'not installed',
        platform === 'win32'
          ? 'Lima has no native Windows build and RayTrace does not download it there; use WSL2 or a cloud sandbox: https://github.com/Godcreatebugs/raytrace-cli/blob/main/docs/windows.md'
          : 'install Lima: https://lima-vm.io/docs/installation/');
    }
  }

  if (platform === 'darwin') {
    const [major, minor = 0] = macVersion();
    // Lima uses Apple's own virtualization (vz) from macOS 13.5; before that, QEMU.
    if (major > 13 || (major === 13 && minor >= 5)) row(true, 'virtualization', `macOS ${major}.${minor}: Apple Virtualization, nothing to install`);
    else if (onPath(qemu())) row(true, 'virtualization', `macOS ${major}.${minor}: QEMU`);
    else row(false, 'virtualization', `macOS ${major}.${minor} needs QEMU for the VM`, 'brew install qemu');
  } else if (platform === 'linux') {
    row(onPath(qemu()) ? true : false, 'qemu', onPath(qemu()) ? qemu() : `${qemu()} not found`,
      'install QEMU: sudo apt install qemu-system   (Fedora: sudo dnf install qemu-kvm; Arch: sudo pacman -S qemu-full)');
    if (!existsSync('/dev/kvm')) row(null, 'kvm', 'no /dev/kvm: the VM will be very slow (turn on virtualization, or nested virtualization in a VM)');
    else {
      try { accessSync('/dev/kvm', constants.R_OK | constants.W_OK); row(true, 'kvm', '/dev/kvm'); }
      catch { row(false, 'kvm', 'no access to /dev/kvm', 'sudo usermod -aG kvm $USER, then log out and in again'); }
    }
  }

  // The VM forwards the evidence viewer here; while it runs, the port is its own.
  if (!vmRunning && await checkPort(VIEWER_PORT)) {
    row(false, 'port 8798', 'in use; the evidence viewer needs it',
      wslDistro ? 'stop what holds it' : 'stop what holds it (another Lima VM? limactl list)');
  }
  const gib = totalmem() / 1024 ** 3;
  if (gib < 8) row(null, 'memory', `${gib.toFixed(0)} GiB; the VM takes 4 GiB while it runs`);

  if (vmRunning && typeof runInVm === 'function') {
    try {
      const docker = runInVm(['docker', 'info', '--format', '{{json .Runtimes}}'], { check: false });
      if (docker?.status === 0) {
        row(true, 'docker (in VM)', 'responding');
        const hasGvisor = typeof docker.stdout === 'string' && docker.stdout.includes('raytace-gvisor');
        row(hasGvisor ? true : false, 'raytace-gvisor', hasGvisor ? 'runtime registered' : 'runtime missing from Docker', 'run setup in VM');
      } else {
        row(false, 'docker (in VM)', 'not responding or daemon down', 'sudo systemctl restart docker in VM');
      }

      const runsc = runInVm(['/usr/local/bin/runsc', '--version'], { check: false });
      row(runsc?.status === 0 ? true : false, 'runsc (in VM)', runsc?.status === 0 ? String(runsc.stdout).trim().split('\n')[0] : 'missing from /usr/local/bin/runsc');

      for (const svc of ['collector', 'viewer', 'dns']) {
        const active = runInVm(['systemctl', 'is-active', `raytace-${svc}`], { check: false });
        const isOk = active?.status === 0 && String(active.stdout).trim() === 'active';
        row(isOk ? true : false, `raytace-${svc}`, isOk ? 'active' : `inactive (${String(active?.stdout ?? '').trim() || 'failed'})`, `sudo systemctl restart raytace-${svc}`);
      }

      const sock = runInVm(['test', '-S', '/run/raytace/events.sock'], { check: false });
      row(sock?.status === 0 ? true : false, 'collector socket', sock?.status === 0 ? '/run/raytace/events.sock exists' : 'missing /run/raytace/events.sock');

      const firewall = runInVm(['sudo', 'iptables', '-S', 'DOCKER-USER'], { check: false });
      const open = firewall?.status === 0 ? sandboxReach(String(firewall.stdout)) : null;
      row(open?.length === 0, 'sandbox firewall', !open ? 'could not read the rules' : open.length ? `sandboxes can reach ${open.join(', ')} on this machine` : 'sandboxes reach only the bridge', 'sudo python3 /opt/raytace/network.py in VM');
    } catch (err) {
      row(false, 'vm diagnostics', `could not inspect VM: ${err.message}`);
    }
  }

  return rows;
}
