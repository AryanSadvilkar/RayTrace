// `raytrace sandbox … --local`: sandboxes on this machine, in a Lima Linux VM.
//
// Your project never leaves the machine. The VM runs each sandbox as a Docker
// container under gVisor; the collector beside it (worker/sandbox) records the
// commands, files and connections it makes, independently of the agent, and the
// dashboard shows them, read from the evidence viewer. The sandbox's Claude Code
// hook sends its transcript to this CLI's proxy through the sandbox bridge
// (proxy/sandbox-bridge.mjs), so its sessions show in the local dashboard.
//
// Lima picks the VM type for the host: macOS and Linux work; Windows is
// experimental. Sign in to Claude Code or Codex inside the sandbox: no key is
// passed in from here.
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join, posix } from 'node:path';
import { AGENTS } from './agents.mjs';
import { paths } from './paths.mjs';
import { portInUse, runningPid, start as startProxy, stop as stopProxy } from './proxy-process.mjs';
import { portOf, readConfig } from './config.mjs';
import { ensureToken } from '../proxy/local-token.mjs';
import { viewerTokenFor } from '../proxy/request-policy.mjs';
import { LIMA_VERSION, canDownload, checks, downloadLima, findLima } from './lima.mjs';
import { maybeStarPrompt } from './star.mjs';
import {
  buildSandboxGitConfig,
  connectScript,
  localRepo,
  normalizeRepoEntry,
  parseRepoSpec,
  pushPrefix,
  serializeRepos,
} from './github.mjs';

export { buildSandboxGitConfig };

const say = (line = '') => console.log(line);
const VM = 'raytrace';
const ID = /^rtp-[a-f0-9]{32}$/;
// How a local sandbox is named on the command line: unique among them.
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SOURCE = join(paths.root, 'worker', 'sandbox');
const HOOK = join(SOURCE, 'claude-hook.mjs');
const REGISTRY = join(paths.home, 'sandboxes.json');
// Where the proxy keeps each sandbox's copy of its Claude Code transcripts,
// and where the first local sandboxes' bridge kept them.
const transcripts = (id) => join(paths.home, 'claude-code', id);
const earlierTranscripts = (id) => join(paths.home, 'sandboxes', id, 'claude');
// Logs kept when a sandbox is destroyed without them.
const ARCHIVE = join(paths.home, 'archive');
// What the VM's setup was last run from; a CLI upgrade that changes it runs setup again.
const SETUP_MARK = '/etc/raytace/cli-setup';
// Lima's and the VM setup's own output, which is long: shown only when a step fails.
const VM_LOG = join(paths.logs, 'sandbox-vm.log');

/** Local sandboxes this CLI made: id → {name, root, token, created}. */
export function registry() {
  try { return JSON.parse(readFileSync(REGISTRY, 'utf8')); } catch { return {}; }
}
function save(boxes) {
  mkdirSync(paths.home, { recursive: true });
  writeFileSync(REGISTRY, `${JSON.stringify(boxes, null, 2)}\n`, { mode: 0o600 });
}
const byName = (boxes, name) => Object.keys(boxes).find((id) => boxes[id].name === name);
/** Whether a sandbox id or name is one of this machine's local sandboxes. */
export const isLocal = (ref) => Boolean(ref && (registry()[ref] || byName(registry(), ref)));

let lima = null;
/** The limactl to run: the user's own Lima, or the one RayTrace downloaded. */
function limactlBinary() {
  lima ??= findLima()?.binary;
  if (!lima) throw new Error('Lima is not set up. `raytrace sandbox create --local` sets it up; `raytrace doctor` says what is missing.');
  return lima;
}

const tail = (file, lines = 25) => { try { return readFileSync(file, 'utf8').trimEnd().split('\n').slice(-lines).join('\n'); } catch { return ''; } };

/**
 * Runs limactl. `inherit` gives it the terminal (a shell); `log` sends its
 * output to the VM log instead, and on failure shows the log's last lines.
 */
function limactl(args, { input, inherit = false, log = false, check = true } = {}) {
  let fd = null;
  if (log) {
    mkdirSync(paths.logs, { recursive: true });
    fd = openSync(VM_LOG, 'a');
    writeFileSync(fd, `\n=== ${new Date().toISOString()} limactl ${args.join(' ')} ===\n`);
  }
  let result;
  try {
    result = spawnSync(limactlBinary(), args, {
      input, stdio: inherit ? 'inherit' : [input === undefined ? 'ignore' : 'pipe', fd ?? 'pipe', fd ?? 'pipe'],
      encoding: inherit || log ? undefined : 'utf8', maxBuffer: 64 * 1024 * 1024,
    });
  } finally { if (fd !== null) closeSync(fd); }
  if (result.error) throw result.error;
  if (check && result.status !== 0) {
    const detail = log ? `${tail(VM_LOG)}\n(full log: ${VM_LOG})` : String(result.stderr ?? '').trim().split('\n').slice(-6).join('\n');
    throw new Error(`limactl ${args[0]} failed${detail ? `:\n${detail}` : ''}`);
  }
  return result;
}

/** A command in the VM as root: projects.py and setup.py run there. */
export const inVm = (args, options) => limactl(['shell', '--workdir', '/', VM, 'sudo', ...args], options);
const projects = (args, options) => inVm(['python3', '/opt/raytace/projects.py', ...args], options);

/** Removes the RayTrace VM and every local sandbox in it; false when there was none. */
export function deleteVm() {
  if (!findLima()?.binary || !vmStatus()) return false;
  limactl(['delete', '--force', VM], { log: true });
  return true;
}

export function vmStatus() {
  const listed = limactl(['list', '--format', '{{.Name}} {{.Status}}']).stdout;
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
function ensureVm() {
  const status = vmStatus();
  if (!status) {
    say(`Creating the RayTrace VM "${VM}" (first time only: it downloads Ubuntu, a few minutes)...`);
    limactl(['start', '--name', VM, '--tty=false', join(SOURCE, 'lima.yaml')], { log: true });
  } else if (status !== 'Running') {
    say(`Starting the RayTrace VM "${VM}"...`);
    limactl(['start', '--tty=false', VM], { log: true });
  }
  const version = setupVersion();
  const installed = inVm(['cat', SETUP_MARK], { check: false }).stdout?.trim();
  if (installed !== version) installInVm(version);
  // Through stdin: arguments are visible to every account in `ps`. Written each
  // time, so a new token or a rebuilt VM never leaves the viewer locked.
  inVm(['sh', '-c', 'umask 077; cat > /etc/raytace/viewer-token'], { input: `${viewerTokenFor(ensureToken(paths.home))}\n` });
}

function installInVm(version) {
  say(`Installing gVisor, the evidence collector and the sandbox image in the VM (a few minutes; progress in ${VM_LOG})...`);
  inVm(['rm', '-rf', '/tmp/raytrace-sandbox-source']);
  limactl(['shell', '--workdir', '/', VM, 'mkdir', '-p', '/tmp/raytrace-sandbox-source']);
  limactl(['copy', '-r', `${SOURCE}/.`, `${VM}:/tmp/raytrace-sandbox-source/`]);
  // Only worker/sandbox is copied, not package.json: the core learns its version from this
  // (core.version()), which names the image it builds and what `projects.py version` reports.
  inVm(['sh', '-c', 'cat > /tmp/raytrace-sandbox-source/VERSION'], { input: `${packageVersion()}\n` });
  inVm(['python3', '/tmp/raytrace-sandbox-source/setup.py'], { log: true });
  inVm(['sh', '-c', `echo ${version} > ${SETUP_MARK}`]);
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
export async function preflight(flags, { confirm, interactive }) {
  let vmRunning = false;
  try { vmRunning = Boolean(findLima()?.binary) && vmStatus() === 'Running'; } catch { /* reported below */ }
  const rows = await checks({ vmRunning });
  for (const { ok, label, detail } of rows) if (ok === null && label !== 'lima') say(`Note (${label}): ${detail}`);
  const failed = rows.filter((row) => row.ok === false);
  if (failed.length) {
    throw new Error(`This machine is not ready for local sandboxes:\n${failed.map((row) => `  ${row.label}: ${row.detail}${row.fix ? `\n    fix: ${row.fix}` : ''}`).join('\n')}`);
  }
  if (findLima()?.binary) return;
  if (!canDownload()) throw new Error('Local sandboxes need Lima: https://lima-vm.io/docs/installation/');
  const question = `Local sandboxes run in a Linux VM made with Lima (open source, Apache-2.0), which is not installed. `
    + `Download Lima ${LIMA_VERSION} (about 25-40 MB) into ${join(paths.home, 'lima')}? No admin rights needed.`;
  if (!flags.yes) {
    if (!interactive()) throw new Error(`${question}\nRun again with --yes to download it, or install Lima yourself: https://lima-vm.io/docs/installation/`);
    if (!(await confirm(question, true))) throw new Error('Not downloaded. Install Lima yourself to use local sandboxes: https://lima-vm.io/docs/installation/');
  }
  lima = (await downloadLima(say)).binary;
}

export const missingLocalSandboxMessage = (ref) => `No local sandbox named "${ref}". List them with: raytrace sandbox list --local`;
export const ambiguousLocalSandboxMessage = () => 'More than one local sandbox. Name one with: raytrace sandbox list --local';

/** A local sandbox's id, from its id or name; with neither, the only one there is. */
function pickId(ref) {
  const boxes = registry();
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
export function sandboxName(flags, root) {
  const name = flags.name ?? basename(root).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[^A-Za-z0-9]+/, '').slice(0, 64);
  if (!NAME.test(name)) throw new Error(`"${name}" cannot be a sandbox name: use letters, digits, dot, dash and underscore (up to 64), starting with a letter or digit.`);
  if (byName(registry(), name)) throw new Error(`There is already a local sandbox named ${name}. Pick another with --name, or destroy that one: raytrace sandbox destroy ${name}`);
  return name;
}

export async function create(name, { root, files, skipped, total, archive, connect = null }) {
  ensureVm();
  const id = `rtp-${randomBytes(16).toString('hex')}`;
  const token = randomBytes(32).toString('base64url');
  say(`Copying ${files.length} files (${(total / 1048576).toFixed(1)} MiB) from ${root} into a new sandbox`);
  if (skipped.length) say(`Left out (${skipped.length}): ${skipped.slice(0, 8).join(', ')}${skipped.length > 8 ? ', ...' : ''}`);
  projects(['create', id, '--archive', '-'], { input: archive });
  // Recorded before anything else can fail, so destroy can always find it.
  const record = { name, root, token, created: new Date().toISOString(), ...(connect ? { repos: [connect.repo] } : {}) };
  save({ ...registry(), [id]: record });
  projects(['start', id]);
  projects(['enable-claude', id], { input: readFileSync(HOOK) });
  projects(['set-token', id], { input: token });
  if (connect) syncGitConfig(id, record);
  await ensureBridge();
  say(`\nLocal sandbox ${name} (${id}) is running.`);
  let notConnected = null;
  if (connect) {
    say(`Connecting it to GitHub: ${connect.repo}...`);
    try {
      const msg = execConnectScript(id, connect);
      say(`${msg} ${localPushRule(id)}`);
    } catch (error) {
      notConnected = error;
    }
  }
  say('Claude Code sessions in it go to your local dashboard; commands, files and connections are recorded in the VM.');
  say(`Open it:  raytrace connect ${name}`);
  if (notConnected) {
    throw new Error(`${name} (${id}) was created, but not connected to GitHub: ${notConnected.message}\n`
      + `Try again: raytrace sandbox repos ${name} --add ${connect.repo} --connect`);
  }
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
} = {}) {
  const parentId = pickId(parentRef);
  const boxes = registry();
  const parent = boxes[parentId];
  const childName = requestedName ? sandboxName({ name: requestedName }, parent.root || parent.name) : defaultBranchName(parent.name, boxes);
  ensureVm();
  const childId = `rtp-${randomBytes(16).toString('hex')}`;
  const token = randomBytes(32).toString('base64url');
  say(`Branching local sandbox ${childName} from ${parent.name} (${parentId})...`);
  const resRaw = projects(['branch', childId], {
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
    ...registry(),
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
  });
  projects(['start', childId]);
  projects(['enable-claude', childId], { input: readFileSync(HOOK) });
  projects(['set-token', childId], { input: token });
  await ensureBridge();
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
export function localSandboxes() {
  const boxes = registry();
  if (!Object.keys(boxes).length) return { vmRunning: false, sandboxes: [] };
  let running = false;
  try { running = vmStatus() === 'Running'; } catch { /* no Lima: nothing can be running */ }
  const states = running ? Object.fromEntries(JSON.parse(projects(['list']).stdout || '[]').map((box) => [box.id, box.status])) : {};
  const sandboxes = Object.entries(boxes).map(([id, { token, ...box }]) => ({
    id, ...box, status: running ? (states[id] === 'running' ? 'running' : states[id] ? 'stopped' : 'missing') : 'stopped',
  }));
  return { vmRunning: running, sandboxes };
}

export async function list() {
  const { vmRunning: running, sandboxes } = localSandboxes();
  if (!sandboxes.length) { say('No local sandboxes. Create one from a Git repository: raytrace sandbox create --local'); return; }
  for (const box of sandboxes) {
    const age = Math.round((Date.now() - Date.parse(box.created)) / 60000);
    const parentTag = box.parent_sandbox_id ? `  from:${box.parent_sandbox_name || box.parent_sandbox_id.slice(0, 12)}` : '';
    say(`${box.name.padEnd(20)}  ${box.status.padEnd(8)}  ${box.id}${parentTag}  (${age < 120 ? `${age} min` : `${Math.round(age / 60)} h`} old, local)`);
  }
  if (!running) say(`\nThe RayTrace VM is stopped; \`raytrace sandbox start <name>\` starts it.`);
}

const localPushRule = (id) => `Agents in it push only to ${pushPrefix(id)}<branch>; any other branch, main included, is refused.`;

function syncGitConfig(id, box) {
  const content = buildSandboxGitConfig({ token: box?.token, repos: box?.repos ?? [] });
  projects(['set-gitconfig', id], { input: content });
}

function execConnectScript(id, { repo, ref, commit }) {
  const script = connectScript({ repo, sandboxId: id, ref, commit });
  const raw = projects(['exec', id], {
    input: JSON.stringify({ argv: ['sh', '-c', script], cwd: '/workspace', mode: 'capture', timeout_seconds: 300 }),
  }).stdout;
  const outcome = JSON.parse(raw.trim().split('\n').at(-1) || '{}');
  if (outcome.exit_code !== 0) {
    throw new Error(String(outcome.output || (outcome.timed_out ? 'git setup timed out' : 'git setup failed')).trim());
  }
  const branch = String(outcome.output ?? '').match(/on branch (\S+)\./)?.[1];
  return branch
    ? `/workspace in ${id} is a clone of ${repo} on branch ${branch}.`
    : `${repo} is attached to ${id}. ${String(outcome.output ?? '').trim().replace(/^RayTrace: /, '')}`.trim();
}

function isVmRunningQuick() {
  try { return Boolean(findLima()?.binary) && vmStatus() === 'Running'; } catch { return false; }
}

function hereForLocal(repo, cwd = process.cwd()) {
  try {
    const top = spawnSync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' });
    if (top.status !== 0) return {};
    const here = localRepo(top.stdout.trim());
    return here.repo && here.repo.toLowerCase() === repo.toLowerCase() ? { commit: here.commit, ref: here.ref } : {};
  } catch { return {}; }
}

/** `raytrace sandbox repos [id] [--add owner/name[:read|write] ...] [--remove owner/name ...] [--connect]` for local sandboxes. */
export async function repos(ref, flags = {}) {
  const add = (flags.add || []).map(parseRepoSpec);
  const remove = (flags.remove || []).map((raw) => parseRepoSpec(raw).repo);
  if (flags.connect && (add.length !== 1 || remove.length)) {
    throw new Error('--connect makes /workspace a clone of one repository: give it exactly one --add owner/name.');
  }
  const targetId = pickId(ref);
  const boxes = registry();
  const box = boxes[targetId];
  const current = (box.repos || []).map(normalizeRepoEntry).filter((entry) => entry.repo);

  if (flags.connect) {
    const entry = add[0];
    const idx = current.findIndex((existing) => existing.repo.toLowerCase() === entry.repo.toLowerCase());
    const nextRepos = idx >= 0
      ? current.map((e, i) => (i === idx ? { repo: e.repo, mode: entry.mode } : e))
      : [...current, entry];
    box.repos = serializeRepos(nextRepos);
    save({ ...boxes, [targetId]: box });
    ensureVm();
    startWithHook(targetId);
    syncGitConfig(targetId, box);
    await ensureBridge();
    say(execConnectScript(targetId, { repo: entry.repo, ...hereForLocal(entry.repo) }));
  } else if (add.length || remove.length) {
    const removeSet = new Set(remove.map((r) => r.toLowerCase()));
    const merged = current.filter((entry) => !removeSet.has(entry.repo.toLowerCase()));
    for (const entry of add) {
      const idx = merged.findIndex((existing) => existing.repo.toLowerCase() === entry.repo.toLowerCase());
      if (idx >= 0) merged[idx] = { repo: merged[idx].repo, mode: entry.mode };
      else merged.push(entry);
    }
    box.repos = serializeRepos(merged);
    save({ ...boxes, [targetId]: box });
    if (isVmRunningQuick()) {
      try { syncGitConfig(targetId, box); } catch { /* applied on next start */ }
    }
  }

  const list = registry()[targetId]?.repos || [];
  if (!list.length) {
    say(`No GitHub repositories attached to ${targetId}. Attach one: raytrace sandbox repos ${targetId} --add owner/name`);
    return;
  }
  say(`GitHub repositories ${targetId} may open:`);
  for (const entry of list) {
    if (typeof entry === 'string') say(`  ${entry}`);
    else if (entry && typeof entry === 'object') say(`  ${entry.repo}${entry.mode === 'read' ? '  (read-only)' : ''}`);
  }
  say(localPushRule(targetId));
}

/** Starts a sandbox and gives it this version's hook: the VM keeps the copy
 * the sandbox was created with, which a newer RayTrace has since changed. */
function startWithHook(id) {
  projects(['start', id]);
  projects(['enable-claude', id], { input: readFileSync(HOOK) });
  const box = registry()[id];
  if (box?.repos?.length) syncGitConfig(id, box);
}

export async function start(id) {
  id = pickId(id);
  ensureVm();
  startWithHook(id);
  await ensureBridge();
  say(`${registry()[id].name} running`);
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
export async function files(ref, change = {}) {
  const id = pickId(ref);
  const changing = ['restrict', 'report', 'clear'].some((key) => change[key]?.length);
  // Refuse a bad path before the VM is started for it.
  if (changing) changedLists({}, change);
  ensureVm();
  const { name } = registry()[id];
  const read = (args, options) => JSON.parse(projects(args, options).stdout);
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

export async function stop(id) {
  id = pickId(id);
  if (vmStatus() === 'Running') projects(['stop', id]);
  say(`${registry()[id].name} stopped; its files are kept`);
  await maybeStarPrompt();
}

const stamp = () => new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);

/** The sandbox's Claude Code session ids, from the bridge's transcript copies. */
function sessionIds(id) {
  const listed = (folder) => { try { return readdirSync(folder).filter((file) => file.endsWith('.jsonl')).map((file) => file.slice(0, -6)); } catch { return []; } };
  return [...listed(transcripts(id)), ...listed(earlierTranscripts(id))];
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
export async function destroy(ref, flags, { ask, interactive }) {
  let deleteLogs = logsChoice(flags);
  const id = pickId(ref);
  const box = registry()[id];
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

  ensureVm();
  const inVmNow = JSON.parse(projects(['list']).stdout || '[]');
  const exists = inVmNow.some((item) => item.id === id);
  // Its Playground forks, which are sandboxes of their own in the VM.
  const forks = inVmNow.filter((item) => item.fork_of === id).map((item) => item.id);
  // Stopped first: stopping is recorded too, and must not land after the logs are dealt with.
  if (exists) projects(['stop', id]);
  if (deleteLogs) {
    // Its sessions are filed under its id; ones recorded before that, under their own.
    const { openEvidenceStore } = await import('../proxy/evidence-store.mjs');
    const store = openEvidenceStore(paths.database);
    try { store.forgetSessions([id, ...sessionIds(id)]); } finally { store.close(); }
    rmSync(transcripts(id), { recursive: true, force: true });
    rmSync(join(paths.home, 'sandboxes', id), { recursive: true, force: true });
  } else {
    const folder = join(ARCHIVE, `${box.name}-${stamp()}`);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const { token, ...about } = box;
    writeFileSync(join(folder, 'sandbox.json'), `${JSON.stringify({ id, ...about, destroyed: new Date().toISOString() }, null, 2)}\n`);
    if (exists) writeFileSync(join(folder, 'runtime-evidence.jsonl'), projects(['evidence', id]).stdout);
    for (const from of [transcripts(id), earlierTranscripts(id)]) {
      if (existsSync(from)) { renameSync(from, join(folder, 'claude-code')); break; }
    }
    // Forks' transcripts are filed under their own ids; their recorded
    // commands are already in the dashboard, with the forks themselves.
    for (const fork of forks) {
      if (!existsSync(transcripts(fork))) continue;
      mkdirSync(join(folder, 'forks'), { recursive: true, mode: 0o700 });
      renameSync(transcripts(fork), join(folder, 'forks', fork));
    }
    rmSync(join(paths.home, 'sandboxes', id), { recursive: true, force: true });
    say(`Logs moved to ${folder}`);
    say('Its Claude Code sessions stay in your dashboard.');
  }
  // The VM's record of it goes either way: deleted, or by now in the archive.
  for (const fork of forks) {
    projects(['stop', fork], { check: false });
    projects(['delete', fork, '--confirm', fork, '--forget-evidence']);
  }
  if (deleteLogs) for (const fork of forks) rmSync(transcripts(fork), { recursive: true, force: true });
  if (exists) projects(['delete', id, '--confirm', id, '--forget-evidence']);
  const boxes = registry();
  delete boxes[id];
  save(boxes);
  say(`${box.name} destroyed${forks.length ? `, with its ${forks.length} Playground fork${forks.length === 1 ? '' : 's'}` : ''}${deleteLogs ? ', and its logs' : ''}.`);
  // The proxy keeps the Playground's forks in memory: one this CLI started is
  // restarted, so the forks just deleted are not listed any more.
  if (deleteLogs && forks.length && runningPid()) { await stopProxy(); await startProxy(); }
}

/** A terminal in the sandbox, through the VM; with `claude`, Claude Code
 * starts in it first. Leaving it keeps the sandbox running. */
/** The local dashboard's Prompts, only those that ran in this sandbox. */
export const promptsLink = (id) => `http://127.0.0.1:${portOf(readConfig())}/?box=${encodeURIComponent(id)}`;

export async function shell(id, { agent } = {}) {
  id = pickId(id);
  ensureVm();
  startWithHook(id);
  await ensureBridge();
  const { name } = registry()[id];
  say(agent ? `Connected to ${name}, starting ${AGENTS[agent].name} without approval prompts (the sandbox is what contains it); when it exits you are in the sandbox's shell. The sandbox keeps running.`
    : `Connected to ${name}. Run \`claude\` (or codex) here; exit to leave. The sandbox keeps running.`);
  say(`Its prompts, and only its: ${promptsLink(id)}`);
  say('Recorded commands, files and connections: raytrace open, then Sandbox evidence\n');
  projects(['shell', id, ...(agent ? ['--agent', agent] : [])], { inherit: true, check: false });
  say(`\nLeft ${name}. It is still running. Back in: raytrace connect ${name}   Stop it: raytrace sandbox stop ${name}`);
  await maybeStarPrompt();
}
