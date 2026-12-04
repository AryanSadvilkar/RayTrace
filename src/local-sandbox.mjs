// `raytrace sandbox … --local`: sandboxes on this machine, in a Linux VM
// (Lima on macOS/Linux, WSL2 on Windows).
//
// Your project never leaves the machine. The VM runs each sandbox as a Docker
// container under gVisor; the collector beside it (worker/sandbox) records the
// commands, files and connections it makes, independently of the agent, and the
// dashboard shows them, read from the evidence viewer. The sandbox's Claude Code
// hook sends its transcript to this CLI's proxy through the sandbox bridge
// (proxy/sandbox-bridge.mjs), so its sessions show in the local dashboard.
//
// Sign in to Claude Code or Codex inside the sandbox: no key is passed in from here.
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join, posix } from 'node:path';
import { AGENTS } from './agents.mjs';
import { paths } from './paths.mjs';
import { portInUse, start as startProxy, stop as stopProxy, runningPid } from './proxy-process.mjs';
import { portOf, readConfig } from './config.mjs';
import { ensureToken } from '../proxy/local-token.mjs';
import { viewerTokenFor } from '../proxy/request-policy.mjs';
import { LIMA_VERSION, canDownload, checks, downloadLima, findLima } from './lima.mjs';
import { maybeStarPrompt } from './star.mjs';
import { findWslDistro, findWslDistroState, toWslPath, windowsWslAdvice, wslExec } from './windows-wsl.mjs';

const say = (line = '') => console.log(line);
const VM = 'raytrace';
const ID = /^rtp-[a-f0-9]{32}$/;
// How a local sandbox is named on the command line: unique among them.
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SOURCE = join(paths.root, 'worker', 'sandbox');
const HOOK = join(SOURCE, 'claude-hook.mjs');
const registryPath = (home = paths.home) => join(home, 'sandboxes.json');
// Where the proxy keeps each sandbox's copy of its Claude Code transcripts,
// and where the first local sandboxes' bridge kept them.
const transcripts = (id, home = paths.home) => join(home, 'claude-code', id);
const earlierTranscripts = (id, home = paths.home) => join(home, 'sandboxes', id, 'claude');
// Logs kept when a sandbox is destroyed without them.
const archiveDir = (home = paths.home) => join(home, 'archive');
// What the VM's setup was last run from; a CLI upgrade that changes it runs setup again.
const SETUP_MARK = '/etc/raytace/cli-setup';
// VM / setup output, which is long: shown only when a step fails.
const vmLogPath = (logs = paths.logs) => join(logs, 'sandbox-vm.log');

/** Translates a host path for use inside the sandbox VM (WSL2 /mnt/<drive>/... on Windows). */
export function vmHostPath(hostPath, platform = process.platform) {
  return platform === 'win32' ? toWslPath(hostPath) : hostPath;
}

function resolveRuntime(deps = {}) {
  const platform = deps.platform ?? process.platform;
  const run = deps.run ?? spawnSync;
  const home = deps.home ?? paths.home;
  const logs = deps.logs ?? (deps.home ? join(deps.home, 'logs') : paths.logs);
  const vmLog = vmLogPath(logs);
  const distro = platform === 'win32'
    ? (deps.distro !== undefined ? deps.distro : findWslDistro(run))
    : null;
  const execWsl = deps.wslExec ?? ((d, args, opts = {}) => wslExec(d, args, { logFile: vmLog, ...opts, run: opts.run ?? run }));
  return {
    platform,
    run,
    home,
    logs,
    vmLog,
    distro,
    isWsl: platform === 'win32' && Boolean(distro),
    findLima: deps.findLima ?? findLima,
    downloadLima: deps.downloadLima ?? downloadLima,
    canDownload: deps.canDownload ?? canDownload,
    checks: deps.checks ?? checks,
    wslExec: execWsl,
    ensureBridge: deps.ensureBridge ?? ensureBridge,
    maybeStarPrompt: deps.maybeStarPrompt ?? maybeStarPrompt,
    viewerToken: deps.viewerToken ?? (() => viewerTokenFor(ensureToken(home))),
  };
}

/** Local sandboxes this CLI made: id → {name, root, token, created}. */
export function registry(home = paths.home) {
  try { return JSON.parse(readFileSync(registryPath(home), 'utf8')); } catch { return {}; }
}
function save(boxes, home = paths.home) {
  mkdirSync(home, { recursive: true });
  writeFileSync(registryPath(home), `${JSON.stringify(boxes, null, 2)}\n`, { mode: 0o600 });
}
const byName = (boxes, name) => Object.keys(boxes).find((id) => boxes[id].name === name);
/** Whether a sandbox id or name is one of this machine's local sandboxes. */
export const isLocal = (ref, home = paths.home) => Boolean(ref && (registry(home)[ref] || byName(registry(home), ref)));

let lima = null;
/** The limactl to run: the user's own Lima, or the one RayTrace downloaded. */
function limactlBinary(rt = resolveRuntime()) {
  if (rt.findLima !== findLima) {
    const found = rt.findLima()?.binary;
    if (!found) throw new Error('Lima is not set up. `raytrace sandbox create --local` sets it up; `raytrace doctor` says what is missing.');
    return found;
  }
  lima ??= findLima()?.binary;
  if (!lima) throw new Error('Lima is not set up. `raytrace sandbox create --local` sets it up; `raytrace doctor` says what is missing.');
  return lima;
}

const tail = (file, lines = 25) => { try { return readFileSync(file, 'utf8').trimEnd().split('\n').slice(-lines).join('\n'); } catch { return ''; } };

/**
 * Runs limactl. `inherit` gives it the terminal (a shell); `log` sends its
 * output to the VM log instead, and on failure shows the log's last lines.
 */
function limactl(args, { input, inherit = false, log = false, check = true } = {}, rt = resolveRuntime()) {
  let fd = null;
  if (log) {
    mkdirSync(rt.logs, { recursive: true });
    fd = openSync(rt.vmLog, 'a');
    writeFileSync(fd, `\n=== ${new Date().toISOString()} limactl ${args.join(' ')} ===\n`);
  }
  let result;
  try {
    result = rt.run(limactlBinary(rt), args, {
      input, stdio: inherit ? 'inherit' : [input === undefined ? 'ignore' : 'pipe', fd ?? 'pipe', fd ?? 'pipe'],
      encoding: inherit || log ? undefined : 'utf8', maxBuffer: 64 * 1024 * 1024,
    });
  } finally { if (fd !== null) closeSync(fd); }
  if (result.error) throw result.error;
  if (check && result.status !== 0) {
    const detail = log ? `${tail(rt.vmLog)}\n(full log: ${rt.vmLog})` : String(result.stderr ?? '').trim().split('\n').slice(-6).join('\n');
    throw new Error(`limactl ${args[0]} failed${detail ? `:\n${detail}` : ''}`);
  }
  return result;
}

/** A command in the VM as root: projects.py and setup.py run there. */
export function inVm(args, options = {}) {
  const rt = resolveRuntime(options);
  if (rt.platform === 'win32') {
    if (!rt.distro) {
      const wsl = windowsWslAdvice(rt.run);
      throw new Error(`Native Windows cannot run the local sandbox VM; use a WSL2 Linux distribution or a cloud sandbox.\n  fix: ${wsl.fix}`);
    }
    return rt.wslExec(rt.distro, args, options);
  }
  return limactl(['shell', '--workdir', '/', VM, 'sudo', ...args], options, rt);
}
const projects = (args, options = {}) => inVm(['python3', '/opt/raytace/projects.py', ...args], options);

/** Removes the RayTrace VM (or RayTrace runtime inside WSL2) and every local sandbox in it; false when there was none. */
export function deleteVm(deps = {}) {
  const rt = resolveRuntime(deps);
  if (rt.platform === 'win32') {
    if (!rt.distro) return false;
    const present = inVm(['sh', '-c', 'test -e /etc/raytace || test -e /opt/raytace || test -e /var/lib/raytace'], { ...deps, check: false });
    if (present.status !== 0) return false;
    const cleanupScript = [
      'systemctl disable --now raytace-collector raytace-viewer raytace-dns 2>/dev/null || true',
      'rm -f /etc/systemd/system/raytace-collector.service /etc/systemd/system/raytace-viewer.service /etc/systemd/system/raytace-dns.service /etc/sysctl.d/60-raytace.conf',
      'systemctl daemon-reload 2>/dev/null || true',
      'for c in $(docker ps -aq --filter label=io.raytace.project 2>/dev/null); do docker rm -f "$c" 2>/dev/null || true; done',
      'for v in $(docker volume ls -q --filter label=io.raytace.project 2>/dev/null); do docker volume rm -f "$v" 2>/dev/null || true; done',
      'docker network rm raytace-egress 2>/dev/null || true',
      'for img in $(docker images -q raytace-gvisor-agent 2>/dev/null); do docker rmi -f "$img" 2>/dev/null || true; done',
      'rm -rf /etc/raytace /opt/raytace /var/lib/raytace /run/raytace /tmp/raytrace-sandbox-source',
    ].join('; ');
    inVm(['sh', '-c', cleanupScript], { ...deps, log: true });
    return true;
  }
  if (!rt.findLima()?.binary || !vmStatus(deps)) return false;
  limactl(['delete', '--force', VM], { log: true }, rt);
  return true;
}

export function vmStatus(deps = {}) {
  const rt = resolveRuntime(deps);
  if (rt.platform === 'win32') {
    if (!rt.distro) return null;
    const state = findWslDistroState(rt.distro, rt.run);
    if (state === 'Stopped') {
      return Object.keys(registry(rt.home)).length > 0 ? 'Stopped' : null;
    }
    if (state === 'Running' || deps.wslExec) {
      const mark = rt.wslExec(rt.distro, ['test', '-f', SETUP_MARK], { check: false });
      if (mark?.status === 0) return 'Running';
      return Object.keys(registry(rt.home)).length > 0 ? 'Stopped' : null;
    }
    return null;
  }
  const listed = limactl(['list', '--format', '{{.Name}} {{.Status}}'], {}, rt).stdout;
  const line = listed.split('\n').find((row) => row.split(' ')[0] === VM);
  return line ? line.split(' ')[1] : null;
}

/** Every file setup.py installs from (the core/ package too), by path from SOURCE, sorted. */
export function setupFiles(folder = SOURCE, prefix = '') {
  const found = [];
  for (const entry of readdirSync(join(folder, prefix), { withFileTypes: true })) {
    // A __pycache__ or cache left by running the tests there is no part of what is installed.
    if (entry.name.startsWith('.') || entry.name === '__pycache__') continue;
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) found.push(...setupFiles(folder, path));
    else if (entry.isFile()) found.push(path);
  }
  return found.sort();
}

/** This CLI's package version, which is the sandbox core's. */
export const packageVersion = () => JSON.parse(readFileSync(join(paths.root, 'package.json'), 'utf8')).version;

export function setupVersion(folder = SOURCE) {
  const hash = createHash('sha256');
  for (const path of setupFiles(folder)) hash.update(path).update(readFileSync(join(folder, path)));
  return hash.digest('hex').slice(0, 16);
}

/** The VM up, with gVisor, the collector and the sandbox image as this CLI ships them. */
export function ensureVm(deps = {}) {
  const rt = resolveRuntime(deps);
  if (rt.platform === 'win32') {
    if (!rt.distro) {
      const wsl = windowsWslAdvice(rt.run);
      throw new Error(`Native Windows cannot run the local sandbox VM; use a WSL2 Linux distribution or a cloud sandbox.\n  fix: ${wsl.fix}`);
    }
    const version = setupVersion();
    const installed = inVm(['cat', SETUP_MARK], { ...deps, check: false }).stdout?.trim();
    if (installed !== version) installInVm(version, deps);
    // Through stdin: arguments are visible to every account in `ps`. Written each
    // time, so a new token or a rebuilt runtime never leaves the viewer locked.
    inVm(['sh', '-c', 'umask 077; mkdir -p -m 700 /etc/raytace && cat > /etc/raytace/viewer-token'], { ...deps, input: `${rt.viewerToken()}\n` });
    return;
  }
  const status = vmStatus(deps);
  if (!status) {
    say(`Creating the RayTrace VM "${VM}" (first time only: it downloads Ubuntu, a few minutes)...`);
    limactl(['start', '--name', VM, '--tty=false', join(SOURCE, 'lima.yaml')], { log: true }, rt);
  } else if (status !== 'Running') {
    say(`Starting the RayTrace VM "${VM}"...`);
    limactl(['start', '--tty=false', VM], { log: true }, rt);
  }
  const version = setupVersion();
  const installed = inVm(['cat', SETUP_MARK], { ...deps, check: false }).stdout?.trim();
  if (installed !== version) installInVm(version, deps);
  // Through stdin: arguments are visible to every account in `ps`. Written each
  // time, so a new token or a rebuilt VM never leaves the viewer locked.
  inVm(['sh', '-c', 'umask 077; cat > /etc/raytace/viewer-token'], { ...deps, input: `${rt.viewerToken()}\n` });
}

export function installInVm(version, deps = {}) {
  const rt = resolveRuntime(deps);
  if (rt.isWsl) {
    say(`Installing gVisor, the evidence collector and the sandbox image in WSL2 (${rt.distro}) (a few minutes; progress in ${rt.vmLog})...`);
    const sourceDir = toWslPath(SOURCE);
    inVm(['rm', '-rf', '/tmp/raytrace-sandbox-source'], deps);
    inVm(['mkdir', '-p', '/tmp/raytrace-sandbox-source'], deps);
    inVm(['cp', '-r', `${sourceDir}/.`, '/tmp/raytrace-sandbox-source/'], deps);
    // Only worker/sandbox is copied, not package.json: the core learns its version from this
    // (core.version()), which names the image it builds and what `projects.py version` reports.
    inVm(['sh', '-c', 'cat > /tmp/raytrace-sandbox-source/VERSION'], { ...deps, input: `${packageVersion()}\n` });
    inVm([
      'sh', '-c',
      'RAYTACE_DNS="${RAYTACE_DNS:-$(awk \'/^nameserver/{print $2; exit}\' /etc/resolv.conf 2>/dev/null)}"; '
      + 'export RAYTACE_DNS="${RAYTACE_DNS:-1.1.1.1}"; '
      + 'exec python3 /tmp/raytrace-sandbox-source/setup.py',
    ], { ...deps, log: true });
    inVm(['sh', '-c', `mkdir -p -m 700 /etc/raytace && echo ${version} > ${SETUP_MARK}`], deps);
    return;
  }
  say(`Installing gVisor, the evidence collector and the sandbox image in the VM (a few minutes; progress in ${rt.vmLog})...`);
  inVm(['rm', '-rf', '/tmp/raytrace-sandbox-source'], deps);
  limactl(['shell', '--workdir', '/', VM, 'mkdir', '-p', '/tmp/raytrace-sandbox-source'], {}, rt);
  limactl(['copy', '-r', `${SOURCE}/.`, `${VM}:/tmp/raytrace-sandbox-source/`], {}, rt);
  // Only worker/sandbox is copied, not package.json: the core learns its version from this
  // (core.version()), which names the image it builds and what `projects.py version` reports.
  inVm(['sh', '-c', 'cat > /tmp/raytrace-sandbox-source/VERSION'], { ...deps, input: `${packageVersion()}\n` });
  inVm(['python3', '/tmp/raytrace-sandbox-source/setup.py'], { ...deps, log: true });
  inVm(['sh', '-c', `echo ${version} > ${SETUP_MARK}`], deps);
}

/** Transcripts reach the dashboard through the proxy's sandbox bridge. */
async function ensureBridge() {
  try { await startProxy(); } catch (error) {
    say(`Note: the RayTrace proxy did not start (${error.message.split('\n')[0]}). `
      + 'Commands are still recorded in the VM; Claude Code transcripts reach the dashboard once `raytrace start` works.');
    return;
  }
  // A proxy from before local sandboxes is reused as it is, and has no bridge.
  if (!(await portInUse(Number(readConfig().RAYTRACE_BRIDGE_PORT || 8799)))) {
    say('Note: the running RayTrace proxy has no sandbox bridge (it predates local sandboxes). '
      + 'Restart it so Claude Code sessions reach the dashboard: raytrace stop && raytrace start');
  }
}

/**
 * Before anything is packed or started: what this machine lacks for a local
 * sandbox, each with its fix, and Lima downloaded if the user agrees.
 */
export async function preflight(flags, { confirm, interactive }, deps = {}) {
  const rt = resolveRuntime(deps);
  let vmRunning = false;
  try {
    vmRunning = (rt.isWsl || Boolean(rt.findLima()?.binary)) && vmStatus(deps) === 'Running';
  } catch { /* reported below */ }
  const rows = await rt.checks({
    vmRunning,
    runInVm: (args, opts) => inVm(args, { ...deps, ...opts }),
    platform: rt.platform,
    findWsl: () => rt.distro,
    wslAdvice: () => windowsWslAdvice(rt.run),
    runWsl: rt.wslExec,
  });
  for (const { ok, label, detail } of rows) if (ok === null && label !== 'lima') say(`Note (${label}): ${detail}`);
  const failed = rows.filter((row) => row.ok === false);
  if (failed.length) {
    throw new Error(`This machine is not ready for local sandboxes:\n${failed.map((row) => `  ${row.label}: ${row.detail}${row.fix ? `\n    fix: ${row.fix}` : ''}`).join('\n')}`);
  }
  if (rt.isWsl) return;
  if (rt.findLima()?.binary) return;
  if (!rt.canDownload()) throw new Error('Local sandboxes need Lima: https://lima-vm.io/docs/installation/');
  const question = `Local sandboxes run in a Linux VM made with Lima (open source, Apache-2.0), which is not installed. `
    + `Download Lima ${LIMA_VERSION} (about 25-40 MB) into ${join(rt.home, 'lima')}? No admin rights needed.`;
  if (!flags.yes) {
    if (!interactive()) throw new Error(`${question}\nRun again with --yes to download it, or install Lima yourself: https://lima-vm.io/docs/installation/`);
    if (!(await confirm(question, true))) throw new Error('Not downloaded. Install Lima yourself to use local sandboxes: https://lima-vm.io/docs/installation/');
  }
  lima = (await rt.downloadLima(say)).binary;
}

export const missingLocalSandboxMessage = (ref) => `No local sandbox named "${ref}". List them with: raytrace sandbox list --local`;
export const ambiguousLocalSandboxMessage = () => 'More than one local sandbox. Name one with: raytrace sandbox list --local';

/** A local sandbox's id, from its id or name; with neither, the only one there is. */
function pickId(ref, home = paths.home) {
  const boxes = registry(home);
  if (ref) {
    const id = boxes[ref] ? ref : byName(boxes, ref);
    if (!id) throw new Error(missingLocalSandboxMessage(ref));
    return id;
  }
  const ids = Object.keys(boxes);
  if (ids.length === 1) return ids[0];
  throw new Error(ids.length ? ambiguousLocalSandboxMessage()
    : 'No local sandboxes yet: raytrace sandbox create --local');
}

/** The new sandbox's name: --name, or the repository folder's; unique among local sandboxes. */
export function sandboxName(flags, root, home = paths.home) {
  const name = flags.name ?? basename(root).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[^A-Za-z0-9]+/, '').slice(0, 64);
  if (!NAME.test(name)) throw new Error(`"${name}" cannot be a sandbox name: use letters, digits, dot, dash and underscore (up to 64), starting with a letter or digit.`);
  if (byName(registry(home), name)) throw new Error(`There is already a local sandbox named ${name}. Pick another with --name, or destroy that one: raytrace sandbox destroy ${name}`);
  return name;
}

export async function create(name, { root, files, skipped, total, archive }, deps = {}) {
  const rt = resolveRuntime(deps);
  ensureVm(deps);
  const id = `rtp-${randomBytes(16).toString('hex')}`;
  const token = randomBytes(32).toString('base64url');
  say(`Copying ${files.length} files (${(total / 1048576).toFixed(1)} MiB) from ${root} into a new sandbox`);
  if (skipped.length) say(`Left out (${skipped.length}): ${skipped.slice(0, 8).join(', ')}${skipped.length > 8 ? ', ...' : ''}`);
  projects(['create', id, '--archive', '-'], { ...deps, input: archive });
  // Recorded before anything else can fail, so destroy can always find it.
  save({ ...registry(rt.home), [id]: { name, root, token, created: new Date().toISOString() } }, rt.home);
  projects(['start', id], deps);
  projects(['enable-claude', id], { ...deps, input: readFileSync(HOOK) });
  projects(['set-token', id], { ...deps, input: token });
  await rt.ensureBridge();
  say(`\nLocal sandbox ${name} (${id}) is running.`);
  say('Claude Code sessions in it go to your local dashboard; commands, files and connections are recorded in the VM.');
  say(`Open it:  raytrace connect ${name}`);
}

/** Derives a unique local sandbox name when branching without an explicit `--name`. */
export function defaultBranchName(parentName, boxes = registry()) {
  const base = `${String(parentName || 'sandbox').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[^A-Za-z0-9]+/, '').slice(0, 52)}-branch`;
  if (!byName(boxes, base)) return base;
  for (let n = 2; n < 1000; n += 1) {
    const candidate = `${base.slice(0, 58)}-${n}`;
    if (!byName(boxes, candidate)) return candidate;
  }
  return `${base.slice(0, 50)}-${randomBytes(4).toString('hex')}`;
}

/** Creates a local child sandbox branched from an existing local parent sandbox. */
export async function branch(parentRef, {
  name: requestedName = null,
  inheritWorkspace = true,
  inheritEnv = true,
  inheritAuth = false,
  parentTurnId = null,
} = {}, deps = {}) {
  const rt = resolveRuntime(deps);
  const parentId = pickId(parentRef, rt.home);
  const boxes = registry(rt.home);
  const parent = boxes[parentId];
  const childName = requestedName ? sandboxName({ name: requestedName }, parent.root || parent.name, rt.home) : defaultBranchName(parent.name, boxes);
  ensureVm(deps);
  const childId = `rtp-${randomBytes(16).toString('hex')}`;
  const token = randomBytes(32).toString('base64url');
  say(`Branching local sandbox ${childName} from ${parent.name} (${parentId})...`);
  const resRaw = projects(['branch', childId], {
    ...deps,
    input: JSON.stringify({
      parent: parentId,
      workspace_mode: inheritWorkspace ? 'live' : 'empty',
      inherit_env: Boolean(inheritEnv),
      auth_mode: inheritAuth ? 'owner_session' : 'fresh',
      copy_sandbox_token: false,
      start: false,
    }),
  }).stdout;
  const info = JSON.parse(resRaw.trim().split('\n').at(-1) || '{}');
  const now = new Date().toISOString();
  save({
    ...registry(rt.home),
    [childId]: {
      name: childName,
      root: inheritWorkspace ? (parent.root ?? null) : null,
      token,
      created: now,
      parent_sandbox_id: parentId,
      parent_sandbox_name: parent.name,
      parent_turn_id: parentTurnId || null,
      branched_at: now,
      has_env: Boolean(info.has_env),
    },
  }, rt.home);
  projects(['start', childId], deps);
  projects(['enable-claude', childId], { ...deps, input: readFileSync(HOOK) });
  projects(['set-token', childId], { ...deps, input: token });
  await rt.ensureBridge();
  const details = [inheritWorkspace ? 'workspace cloned' : 'empty workspace'];
  if (info.has_env) details.push('/opt/env cloned');
  details.push(inheritAuth ? 'Claude/Codex login copied (allowlisted files only)' : 'fresh /home/node');
  say(`\nLocal child sandbox ${childName} (${childId}) branched from ${parent.name} (${parentId}).`);
  say(`  ${details.join(' · ')}`);
  if (parentTurnId) say(`  parent turn: ${parentTurnId}`);
  say(`  Connect: raytrace connect ${childName}`);
  return {
    id: childId,
    name: childName,
    parent_sandbox_id: parentId,
    parent_sandbox_name: parent.name,
    parent_turn_id: parentTurnId || null,
    has_env: Boolean(info.has_env),
  };
}

/** This machine's local sandboxes with their state: running, stopped, or
 * missing (in the registry, gone from the VM). `vmRunning` says whether the
 * states were read from the VM; when it is not running, all are stopped. */
export function localSandboxes(deps = {}) {
  const rt = resolveRuntime(deps);
  const boxes = registry(rt.home);
  if (!Object.keys(boxes).length) return { vmRunning: false, sandboxes: [] };
  let running = false;
  try { running = vmStatus(deps) === 'Running'; } catch { /* no VM: nothing can be running */ }
  const states = running ? Object.fromEntries(JSON.parse(projects(['list'], deps).stdout || '[]').map((box) => [box.id, box.status])) : {};
  const sandboxes = Object.entries(boxes).map(([id, { token, ...box }]) => ({
    id, ...box, status: running ? (states[id] === 'running' ? 'running' : states[id] ? 'stopped' : 'missing') : 'stopped',
  }));
  return { vmRunning: running, sandboxes };
}

export async function list(deps = {}) {
  const { vmRunning: running, sandboxes } = localSandboxes(deps);
  if (!sandboxes.length) { say('No local sandboxes. Create one from a Git repository: raytrace sandbox create --local'); return; }
  for (const box of sandboxes) {
    const age = Math.round((Date.now() - Date.parse(box.created)) / 60000);
    const parentTag = box.parent_sandbox_id ? `  from:${box.parent_sandbox_name || box.parent_sandbox_id.slice(0, 12)}` : '';
    say(`${box.name.padEnd(20)}  ${box.status.padEnd(8)}  ${box.id}${parentTag}  (${age < 120 ? `${age} min` : `${Math.round(age / 60)} h`} old, local)`);
  }
  if (!running) say(`\nThe RayTrace VM is stopped; \`raytrace sandbox start <name>\` starts it.`);
}

/** Starts a sandbox and gives it this version's hook: the VM keeps the copy
 * the sandbox was created with, which a newer RayTrace has since changed. */
function startWithHook(id, deps = {}) {
  projects(['start', id], deps);
  projects(['enable-claude', id], { ...deps, input: readFileSync(HOOK) });
}

export async function start(id, deps = {}) {
  const rt = resolveRuntime(deps);
  id = pickId(id, rt.home);
  ensureVm(deps);
  startWithHook(id, deps);
  await rt.ensureBridge();
  say(`${registry(rt.home)[id].name} running`);
}

/**
 * A path as the lists keep it, and as the VM will: from the project's root,
 * `/`-separated, with no `.` segments, repeated or trailing slashes. Paths the
 * VM would refuse (absolute, a `..` segment, NUL) are refused here, naming the flag.
 */
function listPath(path, flag) {
  const given = String(path).trim().replace(/\\/g, '/');
  const shown = `--${flag} ${String(path).trim().replace(/\0/g, '\\0')}`;
  if (given.includes('\0')) throw new Error(`${shown}: a path cannot contain a NUL character.`);
  if (given.startsWith('/') || given.split('/').includes('..')) {
    throw new Error(`${shown}: paths are from the project's root and cannot leave it.`);
  }
  const clean = posix.normalize(given).replace(/\/+$/, '');
  return clean === '.' ? '' : clean;
}

/**
 * The two lists after a change. A file is on one list at most: restricting a
 * reported file moves it, and the other way round. `clear` takes it off both.
 */
export function changedLists(current, { restrict = [], report = [], clear = [] } = {}) {
  const [toRestrict, toReport, toClear] = [['restrict', restrict], ['report', report], ['clear', clear]]
    .map(([flag, paths]) => paths.map((path) => listPath(path, flag)).filter(Boolean));
  const both = toRestrict.filter((path) => toReport.includes(path));
  if (both.length) throw new Error(`${both[0]} is given to both --restrict and --report; pick one.`);
  const gone = new Set([...toClear, ...toRestrict, ...toReport]);
  const keep = (list) => (list ?? []).filter((path) => !gone.has(path));
  const unique = (list) => [...new Set(list)].sort();
  return { restricted: unique([...keep(current.restricted), ...toRestrict]), watched: unique([...keep(current.watched), ...toReport]) };
}

/**
 * Shows or changes a local sandbox's two file lists.
 * Restrict: the agent's file tools are refused at once, and the file is locked
 * read-only for every program from the sandbox's next start.
 * Report: every read and change of the file is recorded as its own line.
 */
export async function files(ref, change = {}, deps = {}) {
  const rt = resolveRuntime(deps);
  const id = pickId(ref, rt.home);
  const changing = ['restrict', 'report', 'clear'].some((key) => change[key]?.length);
  // Refuse a bad path before the VM is started for it.
  if (changing) changedLists({}, change);
  ensureVm(deps);
  const { name } = registry(rt.home)[id];
  const read = (args, options) => JSON.parse(projects(args, { ...deps, ...options }).stdout);
  let lists = read(['guardrails', id]);
  if (changing) {
    const wanted = changedLists(lists, change);
    lists = read(['set-guardrails', id], { input: JSON.stringify(wanted) });
  }
  const show = (title, list, none) => say(`${title}\n${list.length ? list.map((path) => `  ${path}${lists.missing.includes(path) ? '   (no such file in the sandbox yet)' : ''}`).join('\n') : `  ${none}`}`);
  say(`${name}${changing ? ': lists updated' : ''}\n`);
  show('Restrict (the agent cannot change these):', lists.restricted, 'none');
  show('\nReport (every read and change is recorded):', lists.watched, 'none');
  const unlocked = lists.restricted.filter((path) => !lists.read_only.includes(path) && !lists.missing.includes(path));
  if (unlocked.length) {
    say(`\nNot locked yet: ${unlocked.join(', ')}\nThe agent's file tools are refused now. To lock ${unlocked.length === 1 ? 'it' : 'them'} against every program: raytrace sandbox stop ${name} && raytrace sandbox start ${name}`);
  }
  if (!changing) say(`\nChange them: raytrace sandbox files ${name} --restrict <path> | --report <path> | --clear <path>`);
}

export async function stop(id, deps = {}) {
  const rt = resolveRuntime(deps);
  id = pickId(id, rt.home);
  if (vmStatus(deps) === 'Running') projects(['stop', id], deps);
  say(`${registry(rt.home)[id].name} stopped; its files are kept`);
  await rt.maybeStarPrompt();
}

const stamp = () => new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);

/** The sandbox's Claude Code session ids, from the bridge's transcript copies. */
function sessionIds(id, home = paths.home) {
  const listed = (folder) => { try { return readdirSync(folder).filter((file) => file.endsWith('.jsonl')).map((file) => file.slice(0, -6)); } catch { return []; } };
  return [...listed(transcripts(id, home)), ...listed(earlierTranscripts(id, home))];
}

/**
 * What --delete-logs / --keep-logs ask for: true (delete), false (keep), or
 * null (neither, so ask). Both together is a contradiction, not a choice.
 */
export function logsChoice(flags) {
  if (flags['delete-logs'] && flags['keep-logs']) throw new Error('Pick one: --delete-logs or --keep-logs.');
  return flags['delete-logs'] ? true : flags['keep-logs'] ? false : null;
}

/**
 * Deletes a local sandbox, and asks about the logs captured in it: deleted
 * with it, or moved to ~/.raytrace/archive/<name>-<time>/ (the Claude Code
 * transcripts and the VM's command, file and network evidence), staying in
 * the dashboard. --delete-logs / --keep-logs answer without asking; without a
 * terminal and neither flag, the logs are kept.
 */
export async function destroy(ref, flags, { ask, interactive }, deps = {}) {
  const rt = resolveRuntime(deps);
  let deleteLogs = logsChoice(flags);
  const id = pickId(ref, rt.home);
  const box = registry(rt.home)[id];
  if (!flags.yes) {
    if (!interactive()) throw new Error('Pass --yes to destroy without a prompt.');
    say(`This deletes local sandbox ${box.name}: its files, and any sign-in made inside it.`);
    if ((await ask('Type the sandbox name to confirm: ')) !== box.name) { say('Not destroyed.'); return; }
  }
  // A destroyed sandbox can no longer be uploaded, so this is the last chance:
  // asked once, default no, and a failed upload leaves the sandbox in place.
  if (!flags.yes && interactive()
    && /^y(es)?$/i.test((await ask('Upload its evidences to RayTrace cloud first? (yes/no) [no]: ')).trim())) {
    const { uploadLogs } = await import('./upload.mjs');
    await uploadLogs({ sandbox: id, yes: true });
  }
  if (deleteLogs === null) {
    deleteLogs = interactive()
      && /^y(es)?$/i.test((await ask('Also delete the logs captured in this sandbox? (yes/no) [no]: ')).trim());
  }

  ensureVm(deps);
  const inVmNow = JSON.parse(projects(['list'], deps).stdout || '[]');
  const exists = inVmNow.some((item) => item.id === id);
  // Its Playground forks, which are sandboxes of their own in the VM.
  const forks = inVmNow.filter((item) => item.fork_of === id).map((item) => item.id);
  // Stopped first: stopping is recorded too, and must not land after the logs are dealt with.
  if (exists) projects(['stop', id], deps);
  if (deleteLogs) {
    // Its sessions are filed under its id; ones recorded before that, under their own.
    const { openEvidenceStore } = await import('../proxy/evidence-store.mjs');
    const store = openEvidenceStore(deps.database ?? join(rt.home, 'evidence.db'));
    try { store.forgetSessions([id, ...sessionIds(id, rt.home)]); } finally { store.close(); }
    rmSync(transcripts(id, rt.home), { recursive: true, force: true });
    rmSync(join(rt.home, 'sandboxes', id), { recursive: true, force: true });
  } else {
    const folder = join(archiveDir(rt.home), `${box.name}-${stamp()}`);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const { token, ...about } = box;
    writeFileSync(join(folder, 'sandbox.json'), `${JSON.stringify({ id, ...about, destroyed: new Date().toISOString() }, null, 2)}\n`);
    if (exists) writeFileSync(join(folder, 'runtime-evidence.jsonl'), projects(['evidence', id], deps).stdout);
    for (const from of [transcripts(id, rt.home), earlierTranscripts(id, rt.home)]) {
      if (existsSync(from)) { renameSync(from, join(folder, 'claude-code')); break; }
    }
    // Forks' transcripts are filed under their own ids; their recorded
    // commands are already in the dashboard, with the forks themselves.
    for (const fork of forks) {
      if (!existsSync(transcripts(fork, rt.home))) continue;
      mkdirSync(join(folder, 'forks'), { recursive: true, mode: 0o700 });
      renameSync(transcripts(fork, rt.home), join(folder, 'forks', fork));
    }
    rmSync(join(rt.home, 'sandboxes', id), { recursive: true, force: true });
    say(`Logs moved to ${folder}`);
    say('Its Claude Code sessions stay in your dashboard.');
  }
  // The VM's record of it goes either way: deleted, or by now in the archive.
  for (const fork of forks) {
    projects(['stop', fork], { ...deps, check: false });
    projects(['delete', fork, '--confirm', fork, '--forget-evidence'], deps);
  }
  if (deleteLogs) for (const fork of forks) rmSync(transcripts(fork, rt.home), { recursive: true, force: true });
  if (exists) projects(['delete', id, '--confirm', id, '--forget-evidence'], deps);
  const boxes = registry(rt.home);
  delete boxes[id];
  save(boxes, rt.home);
  say(`${box.name} destroyed${forks.length ? `, with its ${forks.length} Playground fork${forks.length === 1 ? '' : 's'}` : ''}${deleteLogs ? ', and its logs' : ''}.`);
  // The proxy keeps the Playground's forks in memory: one this CLI started is
  // restarted, so the forks just deleted are not listed any more.
  if (deleteLogs && forks.length && runningPid()) { await stopProxy(); await startProxy(); }
}

/** A terminal in the sandbox, through the VM; with `claude`, Claude Code
 * starts in it first. Leaving it keeps the sandbox running. */
/** The local dashboard's Prompts, only those that ran in this sandbox. */
export const promptsLink = (id) => `http://127.0.0.1:${portOf(readConfig())}/?box=${encodeURIComponent(id)}`;

export async function shell(id, { agent } = {}, deps = {}) {
  const rt = resolveRuntime(deps);
  id = pickId(id, rt.home);
  ensureVm(deps);
  startWithHook(id, deps);
  await rt.ensureBridge();
  const { name } = registry(rt.home)[id];
  say(agent ? `Connected to ${name}, starting ${AGENTS[agent].name} without approval prompts (the sandbox is what contains it); when it exits you are in the sandbox's shell. The sandbox keeps running.`
    : `Connected to ${name}. Run \`claude\` (or codex) here; exit to leave. The sandbox keeps running.`);
  say(`Its prompts, and only its: ${promptsLink(id)}`);
  say('Recorded commands, files and connections: raytrace open, then Sandbox evidence\n');
  projects(['shell', id, ...(agent ? ['--agent', agent] : [])], { ...deps, inherit: true, check: false });
  say(`\nLeft ${name}. It is still running. Back in: raytrace connect ${name}   Stop it: raytrace sandbox stop ${name}`);
  await rt.maybeStarPrompt();
}
