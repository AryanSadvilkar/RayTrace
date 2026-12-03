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

export const LIMA_VERSION = '2.2.1';
export const WINDOWS_DOCS_PATH = 'docs/windows.md';
export const WINDOWS_DOCS_URL = 'https://github.com/RayTrace-Inc/RayTrace/blob/main/docs/windows.md';
const WINDOWS_DOCS_REF = `${WINDOWS_DOCS_PATH} (${WINDOWS_DOCS_URL})`;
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

export const canDownload = (platform = process.platform, arch = process.arch) => Boolean(RELEASES[`${platform}-${arch}`]);

const NO_DISTROS_RE = /no installed distributions/i;
const WSL_UNAVAILABLE_RE = /not enabled|virtual machine platform|wsl ?2 is not supported|requires an update to its kernel|wsl ?2.*(?:not supported|unavailable|requires)|0x8007019e|0x80370102|wsl is not installed|windows subsystem for linux is not installed/i;
const INTERNAL_DISTRO_RE = /^docker-desktop(?:-data)?$/i;
const defaultRunWsl = (args) => spawnSync('wsl.exe', args, { stdio: ['ignore', 'pipe', 'pipe'] });

/** Decodes wsl.exe output from UTF-16LE (with or without BOM/NUL bytes) or UTF-8 into normalized LF text. */
export function decodeWslOutput(output) {
  if (output == null) return '';
  let text;
  if (Buffer.isBuffer(output) || output instanceof Uint8Array) {
    const buf = Buffer.isBuffer(output) ? output : Buffer.from(output);
    if (buf.length === 0) return '';
    if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
      text = buf.subarray(2).toString('utf16le');
    } else if (buf.includes(0)) {
      text = buf.toString('utf16le');
    } else {
      text = buf.toString('utf8');
    }
  } else {
    text = String(output);
  }
  return text.replace(/\uFEFF/g, '').replace(/\0/g, '').replace(/\r\n?/g, '\n');
}

/** Parses `wsl.exe -l -v` output into `{ name, default, state, version }` entries. */
export function parseWslListVerbose(output) {
  const text = decodeWslOutput(output);
  const distros = [];
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trimEnd();
    if (!line.trim()) continue;
    if (/^\s*NAME\s+STATE\s+VERSION\s*$/i.test(line)) continue;
    const match = /^\s*(\*)?\s*(.+?)\s{2,}(\S+)\s+([12])\s*$/.exec(line)
      || /^\s*(\*)?\s*(\S+)\s+(Running|Stopped|Installing|Converting|Uninstalling)\s+([12])\s*$/i.exec(line);
    if (!match) continue;
    distros.push({
      name: match[2].trim(),
      default: Boolean(match[1]),
      state: match[3],
      version: Number(match[4]),
    });
  }
  return distros;
}

/**
 * Classifies Windows WSL2 readiness into 3 states using `wsl.exe --status` and `wsl.exe -l -v`:
 * - `unavailable` (State A): WSL2 not installed/enabled or WSL1-only -> `wsl --install` + reboot.
 * - `no_distro` (State B): WSL2 installed with no distributions -> `wsl --install -d Ubuntu`.
 * - `ready` (State C): WSL2 + usable distribution -> run RayTrace inside WSL2.
 */
export function detectWsl2({ runWsl = defaultRunWsl } = {}) {
  const stateA = (summary) => ({
    state: 'unavailable',
    code: 'A',
    wslInstalled: false,
    wsl2Supported: false,
    defaultVersion: null,
    distros: [],
    distro: null,
    distroState: null,
    summary,
    nextStep: `Run \`wsl --install\` from an Administrator PowerShell, then reboot. See ${WINDOWS_DOCS_REF}.`,
  });

  const stateB = ({ defaultVersion = 2, distros = [] } = {}) => ({
    state: 'no_distro',
    code: 'B',
    wslInstalled: true,
    wsl2Supported: true,
    defaultVersion,
    distros,
    distro: null,
    distroState: null,
    summary: 'WSL2 is installed, but no Linux distribution is installed',
    nextStep: `Run \`wsl --install -d Ubuntu\` from PowerShell (then open Ubuntu once to finish setup). See ${WINDOWS_DOCS_REF}.`,
  });

  let statusRes;
  try {
    statusRes = runWsl(['--status']);
  } catch (error) {
    return stateA(`WSL2 is unavailable (${error.message})`);
  }
  if (!statusRes || statusRes.error) {
    const reason = statusRes?.error?.code === 'ENOENT'
      ? 'wsl.exe was not found'
      : (statusRes?.error?.message || 'wsl.exe could not run');
    return stateA(`WSL2 is not installed (${reason})`);
  }

  const statusOut = decodeWslOutput(statusRes.stdout);
  const statusErr = decodeWslOutput(statusRes.stderr);
  const statusText = [statusOut, statusErr].filter(Boolean).join('\n').trim();
  const versionMatch = /Default\s+Version:\s*(\d+)/i.exec(statusText);
  const defaultVersion = versionMatch ? Number(versionMatch[1]) : null;

  if (WSL_UNAVAILABLE_RE.test(statusText)) {
    return stateA('WSL2 is not installed or Virtual Machine Platform is disabled');
  }
  if (statusRes.status !== 0 && !NO_DISTROS_RE.test(statusText)) {
    return stateA(statusText
      ? `WSL2 is not available (${statusText.split('\n')[0]})`
      : `WSL2 is not installed (wsl.exe --status exited ${statusRes.status})`);
  }

  let listRes;
  try {
    listRes = runWsl(['-l', '-v']);
  } catch (error) {
    return stateA(`WSL2 is unavailable (${error.message})`);
  }
  if (!listRes || listRes.error) {
    return stateA(`WSL2 is not available (${listRes?.error?.message || 'wsl.exe -l -v failed'})`);
  }

  const listOut = decodeWslOutput(listRes.stdout);
  const listErr = decodeWslOutput(listRes.stderr);
  const listText = [listOut, listErr].filter(Boolean).join('\n').trim();
  if (WSL_UNAVAILABLE_RE.test(listText)) {
    return stateA('WSL2 is not installed or Virtual Machine Platform is disabled');
  }

  const distros = parseWslListVerbose(listOut);
  const usableWsl2 = distros.filter((d) => d.version === 2 && !INTERNAL_DISTRO_RE.test(d.name));
  const usableWsl1 = distros.filter((d) => d.version === 1 && !INTERNAL_DISTRO_RE.test(d.name));

  if (usableWsl2.length > 0) {
    const chosen = usableWsl2.find((d) => d.default) ?? usableWsl2[0];
    const distroArg = /\s/.test(chosen.name) ? `"${chosen.name}"` : chosen.name;
    return {
      state: 'ready',
      code: 'C',
      wslInstalled: true,
      wsl2Supported: true,
      defaultVersion,
      distros,
      distro: chosen.name,
      distroState: chosen.state,
      summary: `WSL2 is ready (${chosen.name}, ${chosen.state})`,
      nextStep: `To create local sandboxes, run RayTrace inside WSL2: open \`wsl -d ${distroArg}\` and run \`raytrace sandbox create --local\` inside your WSL2 repository. See ${WINDOWS_DOCS_REF}.`,
    };
  }

  if (usableWsl1.length > 0) {
    return {
      ...stateA(`only WSL1 distributions are installed (${usableWsl1.map((d) => d.name).join(', ')}); WSL2 is required`),
      wslInstalled: true,
      defaultVersion,
      distros,
    };
  }

  if (defaultVersion === 1 && !/kernel\s+version/i.test(statusText)) {
    return {
      ...stateA('WSL is configured for WSL1 only (Default Version: 1); WSL2 is required'),
      wslInstalled: true,
      defaultVersion,
      distros,
    };
  }

  if (listRes.status !== 0 && !NO_DISTROS_RE.test(listText)) {
    return stateA(listText
      ? `WSL2 is not available (${listText.split('\n')[0]})`
      : `WSL2 is not available (wsl.exe -l -v exited ${listRes.status})`);
  }

  return stateB({ defaultVersion, distros });
}

/** Formats the early refusal error for `raytrace sandbox create --local` on native Windows. */
export function formatWindowsLocalSandboxError(wsl) {
  return [
    'Local sandboxes (`raytrace sandbox create --local`) do not run on native Windows because RayTrace does not download Lima there.',
    `Status: ${wsl.summary}.`,
    `Next step: ${wsl.nextStep}`,
  ].join('\n');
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
  const archive = Buffer.from(await response.arrayBuffer());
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

export async function checks({ vmRunning = false, runInVm = null, platform = process.platform, runWsl } = {}) {
  const rows = [];
  const row = (ok, label, detail, fix) => rows.push({ ok, label, detail, fix });

  if (platform === 'win32') {
    const wsl = detectWsl2({ runWsl });
    row(null, 'platform', `Windows: native local sandboxes are not supported (Lima has no native Windows build); use WSL2 or cloud sandboxes — see ${WINDOWS_DOCS_REF}`);
    row(false, 'lima', 'not available on native Windows (RayTrace does not download Lima there)',
      `Use WSL2 or a cloud sandbox instead. See ${WINDOWS_DOCS_REF}.`);
    if (wsl.state === 'ready') {
      row(true, 'wsl2', `${wsl.summary} — ${wsl.nextStep}`);
    } else {
      row(false, 'wsl2', wsl.summary, wsl.nextStep);
    }
    if (!vmRunning && await portInUse(VIEWER_PORT)) {
      row(false, 'port 8798', 'in use; the evidence viewer needs it', 'stop what holds it (another Lima VM? limactl list)');
    }
    const gib = totalmem() / 1024 ** 3;
    if (gib < 8) row(null, 'memory', `${gib.toFixed(0)} GiB; the VM takes 4 GiB while it runs`);
    return rows;
  }

  if (platform !== 'darwin' && platform !== 'linux') row(false, 'platform', `${platform} is not supported for local sandboxes`);

  const lima = findLima();
  if (lima?.binary) row(true, 'lima', `${lima.version} (${lima.source === 'managed' ? `downloaded by RayTrace, ${MANAGED}` : 'installed'})`);
  else if (canDownload(platform)) {
    row(null, 'lima', `${lima?.old ? `${lima.old} is older than ${MINIMUM.join('.')}` : 'not installed'}; RayTrace downloads Lima ${LIMA_VERSION} on the first \`raytrace sandbox create --local\``);
  } else {
    row(false, 'lima', lima?.old ? `${lima.old} is older than ${MINIMUM.join('.')}` : 'not installed',
      'install Lima: https://lima-vm.io/docs/installation/');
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
  if (!vmRunning && await portInUse(VIEWER_PORT)) {
    row(false, 'port 8798', 'in use; the evidence viewer needs it', 'stop what holds it (another Lima VM? limactl list)');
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
