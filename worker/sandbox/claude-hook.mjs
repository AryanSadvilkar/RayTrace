#!/usr/bin/env node
/**
 * Claude Code hook inside a RayTrace sandbox. projects.py enable-claude
 * installs it root-owned with a managed-settings file, so the agent can
 * neither edit nor turn it off.
 *
 * PreToolUse (Bash): starts the command with `export RAYTRACE_CALL_ID=<the
 * tool call's id>`. The shell carries the id in its argv and every program it
 * starts carries it in its environment, where the gVisor collector reads it
 * (collector.py MARKER_KEYS): the evidence joins the call exactly instead of
 * by command text.
 *
 * PreToolUse and PostToolUse (a file tool): tells the sandbox's recorder which
 * call is at the file, before and after (announce() below).
 *
 * PreToolUse (a file tool): refuses an edit to a file the project's owner
 * restricted (the list projects.py guardrails() writes beside this script),
 * saying why. From the sandbox's next start the file is locked on the host
 * as well, which is what stops every other way of writing it.
 *
 * An attempt on a file the owner restricted or watches (an edit refused, a
 * read, a command naming it) is queued as one line in /tmp/raytace-claude and
 * goes to RayTrace as `events` with the next send: nothing is sent from here
 * before a tool runs, so a refusal is as fast as before. The owner is told.
 *
 * PostToolUse (a tool that can change files) and UserPromptSubmit: snapshots
 * the project folder, so the lab can later put it back exactly as it was at
 * any step. See snapshot() below.
 *
 * Every other event, and those two after their snapshot: sends the
 * transcript's new whole lines, and the snapshot taken, to RayTrace through
 * the RayTrace CLI's sandbox bridge on the host -- the only host service this
 * sandbox can reach -- with the sandbox's token. How far it got is kept in /tmp; if that is lost,
 * RayTrace answers 409 with the size of its copy and sending resumes from
 * there.
 *
 * Never blocks or fails Claude Code: RayTrace being down means no capture.
 */
import { readFileSync, writeFileSync, appendFileSync, mkdirSync, rmdirSync, statSync, lstatSync, readdirSync, readlinkSync, realpathSync, existsSync, openSync, readSync, fstatSync, closeSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join, posix, resolve } from 'node:path';

// The RayTrace CLI's sandbox bridge on the host, as projects.py set it on this
// sandbox (Lima's address for the host when unset).
const BROKER = `${process.env.RAYTRACE_BROKER || 'http://192.168.5.2:8799'}/raytace/ingest/claude-code`;
const CHUNK = 512 * 1024; // even worst-case JSON escaping stays under 4 MiB
// A subagent's calls are in its own transcript (<session>/subagents/agent-<id>.jsonl),
// sent on their own path: a RayTrace without it answers 404 and never mixes them in.
const SUBAGENT_BROKER = `${BROKER}/subagent`;
const SUBAGENT_EVENTS = new Set(['Stop', 'SubagentStop', 'SessionEnd']);
const SUBAGENT_FILE = /^agent-([A-Za-z0-9_-]{1,64})\.jsonl$/;
const MAX_SUBAGENTS = 50;

/** Up to CHUNK bytes of `fd` from `offset`, cut before `endOffset` and never inside a
 * UTF-8 codepoint: decoding half a character would change its bytes and the offset. */
function readFragment(fd, offset, endOffset) {
  const available = endOffset - offset;
  if (available <= 0) return { text: '', more: false };
  const buffer = Buffer.alloc(Math.min(available, CHUNK));
  let end = readSync(fd, buffer, 0, buffer.length, offset);
  let lead = end - 1;
  while (lead >= 0 && (buffer[lead] & 0xc0) === 0x80) lead -= 1;
  if (lead >= 0) {
    const byte = buffer[lead];
    const width = byte < 0x80 ? 1 : byte < 0xe0 ? 2 : byte < 0xf0 ? 3 : 4;
    if (end - lead < width) end = lead;
  }
  return { text: buffer.subarray(0, end).toString('utf8'), more: offset + end < endOffset };
}
const home = process.env.HOME || '/home/node';

let input;
try { input = JSON.parse(readFileSync(0, 'utf8')); } catch { process.exit(0); }

const workspace = process.env.RAYTRACE_WORKSPACE || '/workspace';
const STATE_DIR = '/tmp/raytace-claude';
const MAX_QUEUED_BYTES = 128 * 1024;

// The owner's lists (projects.py guardrails()): `restricted` is refused,
// `watched` is reported. Nothing listed when the file is absent or unreadable.
const listed = (value) => (Array.isArray(value) ? value.filter((file) => typeof file === 'string' && file) : []);
let restricted = [];
let watched = [];
// `blocked`: programs the owner forbids; a command that starts one is refused.
let blocked = [];
let filePolicy = null;
try {
  const lists = JSON.parse(readFileSync(new URL('./guardrails.json', import.meta.url), 'utf8'));
  restricted = listed(lists.restricted);
  watched = listed(lists.watched);
  blocked = listed(lists.blocked);
  if (lists.file_policy && typeof lists.file_policy === 'object') filePolicy = lists.file_policy;
} catch { /* nothing is restricted or watched */ }

const DEFAULT_POLICY_RULES = [
  { pattern: '~/.ssh/**', action: 'deny' },
  { pattern: '~/.aws/**', action: 'deny' },
  { pattern: '**/.env*', action: 'deny' },
];

function policyExpandHome(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  if (s === '~') return home;
  if (s.startsWith('~/')) return `${home}/${s.slice(2)}`;
  const m = s.match(/^(?:\$HOME|\$\{HOME\})(?:\/(.*))?$/);
  return m ? (m[1] ? `${home}/${m[1]}` : home) : s;
}

function policyCanonicalize(targetPath, cwdDir) {
  const expanded = policyExpandHome(targetPath);
  if (!expanded) return '';
  const base = (cwdDir || workspace).replace(/\\/g, '/');
  const norm = expanded.replace(/\\/g, '/');
  const resolved = norm.startsWith('/') ? posix.resolve(norm) : posix.resolve(base, norm);
  try { return realpathSync(resolved).replace(/\\/g, '/'); } catch {
    let cur = resolved;
    const tail = [];
    for (;;) {
      const parent = posix.dirname(cur);
      try {
        const st = lstatSync(cur);
        if (st.isSymbolicLink()) {
          const link = readlinkSync(cur);
          const next = posix.resolve(parent, link, ...tail);
          return policyCanonicalize(next, parent);
        }
        const real = realpathSync(cur).replace(/\\/g, '/');
        return tail.length ? posix.join(real, ...tail) : real;
      } catch {
        if (parent === cur) return resolved;
        tail.unshift(posix.basename(cur));
        cur = parent;
      }
    }
  }
}

function policyGlobRegex(glob) {
  let out = '^';
  for (let i = 0; i < glob.length; i += 1) {
    if (glob.endsWith('/**', i) && i + 3 === glob.length) { out += '(?:/.*)?'; break; }
    if (glob.startsWith('**/', i)) { out += '(?:.*/)?'; i += 2; continue; }
    if (glob.startsWith('**', i)) { out += '.*'; i += 1; continue; }
    const ch = glob[i];
    if (ch === '*') out += '[^/]*';
    else if (ch === '?') out += '[^/]';
    else out += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`${out}$`);
}

function evaluatePolicyPath(targetPath, cwdDir, operation) {
  if (!filePolicy) return null;
  const wsRoot = policyCanonicalize(workspace, workspace).replace(/\/+$/, '') || '/';
  const homeRoot = policyCanonicalize(home, home).replace(/\/+$/, '') || '/';
  const canonical = policyCanonicalize(targetPath, cwdDir);
  if (!canonical) return null;
  const inside = canonical === wsRoot || canonical.startsWith(wsRoot === '/' ? '/' : `${wsRoot}/`);
  const rel = inside ? (canonical === wsRoot ? '.' : canonical.slice(wsRoot === '/' ? 1 : wsRoot.length + 1)) : null;

  const matchRule = (rule) => {
    if (Array.isArray(rule.operations) && operation && !rule.operations.includes(operation)) return false;
    const pat = String(rule.pattern ?? '').trim().replace(/\\/g, '/');
    if (!pat) return false;
    if (pat === '~' || pat.startsWith('~/') || pat.startsWith('$HOME') || pat.startsWith('${HOME}')) {
      const exp = policyExpandHome(pat).replace(home, homeRoot);
      return policyGlobRegex(posix.normalize(exp)).test(canonical);
    }
    if (pat.startsWith('/')) return policyGlobRegex(posix.normalize(pat)).test(canonical);
    if (pat.startsWith('**/')) {
      const rx = policyGlobRegex(pat);
      return (inside && rel && rel !== '.' && rx.test(rel)) || rx.test(canonical.replace(/^\/+/, ''));
    }
    const clean = pat.replace(/^\.\//, '');
    return Boolean(inside && rel && rel !== '.' && policyGlobRegex(clean).test(rel));
  };

  for (const rule of filePolicy.rules ?? []) {
    if (matchRule(rule)) return { action: rule.action, rule: rule.pattern, canonical_path: canonical };
  }
  if (filePolicy.use_defaults !== false) {
    for (const rule of DEFAULT_POLICY_RULES) {
      if (matchRule(rule)) return { action: rule.action, rule: rule.pattern, canonical_path: canonical };
    }
  }
  if (!inside) return { action: filePolicy.outside_workspace || 'warn', rule: 'outside_workspace', canonical_path: canonical };
  return { action: filePolicy.default_action || 'allow', rule: 'default_action', canonical_path: canonical };
}

function commandFileTokens(command) {
  const found = [];
  for (const seg of String(command ?? '').split(/\s*(?:&&|\|\||;|\|)\s*/)) {
    const tokens = seg.trim().split(/\s+/).map((t) => t.replace(/^["']|["']$/g, '')).filter(Boolean);
    for (let i = 1; i < tokens.length; i += 1) {
      const tok = tokens[i];
      if (!tok || tok.startsWith('-') || /^[a-z]+:\/\//i.test(tok)) continue;
      const clean = tok.startsWith('@') ? tok.slice(1) : tok.replace(/^(?:[12&]?>>?|<)/, '');
      if (clean && (clean.startsWith('~') || clean.startsWith('$HOME') || clean.startsWith('/') || clean.startsWith('.') || clean.includes('/'))) {
        found.push(clean);
      }
    }
  }
  return found;
}

// Prefixes that start the program after them rather than being the program.
const WRAPPERS = new Set(['sudo', 'doas', 'env', 'nohup', 'time', 'nice', 'exec', 'command', 'builtin', 'stdbuf']);
// A wrapper's options that take the next word as their value (sudo -u root, nice -n 5).
const VALUED = new Set(['-u', '-g', '-n', '-C', '-p']);

/** The programs a command line starts, by name: the first word of each part
 * between ; & | ( ) ` and new lines, past VAR=value and wrappers, with any
 * path taken off (/usr/bin/curl is curl). Text only: `sh -c 'curl ...'` names
 * sh, which is why the kernel's view (facts.py) is the check that holds. */
function firstPrograms(command) {
  const programs = [];
  for (const part of String(command).split(/[;&|()`\n]+/)) {
    let value = false;
    for (const raw of part.trim().split(/\s+/)) {
      const word = raw.replace(/^\\/, '').replace(/^['"]+|['"]+$/g, '');
      if (value) { value = false; continue; }
      if (!word || /^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) continue;
      const name = word.split('/').pop();
      if (word.startsWith('-')) { value = VALUED.has(word); continue; }
      if (WRAPPERS.has(name)) continue;
      if (name) programs.push(name);
      break;
    }
  }
  return programs;
}

/** A file the tool named, relative to the project; null when it is outside it. */
const inside = (named) => {
  if (typeof named !== 'string' || !named) return null;
  const path = resolve(input.cwd || workspace, named);
  return path.startsWith(`${workspace}/`) ? path.slice(workspace.length + 1) : null;
};

/** One line for the next send; never throws and never waits on the network. */
function queue(event) {
  try {
    if (!/^[0-9a-f-]{36}$/.test(input.session_id ?? '')) return;
    mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
    const file = join(STATE_DIR, `${input.session_id}.events.jsonl`);
    try { if (statSync(file).size > MAX_QUEUED_BYTES) return; } catch { /* none yet */ }
    appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), call_id: input.tool_use_id ?? null, tool: input.tool_name, ...event })}\n`, { mode: 0o600 });
  } catch { /* never disturb Claude Code */ }
}

/**
 * Tells the sandbox's recorder which tool call is at a file. A file tool runs
 * inside Claude Code itself, which carries no call id, so the recorder sees
 * the agent open or replace the file and cannot say for which call. A program
 * started here carries the id in its environment and the file in its
 * arguments, and the recorder reads both (engine.py TOOL_MARK). It does nothing.
 */
function announce(phase, path) {
  if (!path || !/^[A-Za-z0-9_-]{1,128}$/.test(input.tool_use_id ?? '') || typeof input.tool_name !== 'string') return;
  try {
    execFileSync('/bin/true', ['raytrace-tool', phase, input.tool_name, path],
      { env: { ...process.env, RAYTRACE_CALL_ID: input.tool_use_id }, stdio: 'ignore', timeout: 2000 });
  } catch { /* never disturb Claude Code */ }
}

if (input.hook_event_name === 'PreToolUse') {
  const named = input.tool_input?.file_path ?? input.tool_input?.notebook_path ?? input.tool_input?.path;
  if (input.tool_name !== 'Bash' && typeof named === 'string') {
    if (filePolicy) {
      const op = /^(?:Write|Edit|MultiEdit|NotebookEdit)$/.test(input.tool_name) ? 'write' : 'read';
      const decision = evaluatePolicyPath(named, input.cwd || workspace, op);
      if (decision?.action === 'deny') {
        queue({ kind: 'policy_blocked', path: named, canonical_path: decision.canonical_path, rule: decision.rule });
        process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny',
          permissionDecisionReason: `RayTrace file policy: access to "${named}" (${decision.canonical_path}) is denied by rule "${decision.rule}".` } }));
        process.exit(0);
      }
      if (decision?.action === 'warn') {
        queue({ kind: 'policy_warn', path: named, canonical_path: decision.canonical_path, rule: decision.rule });
      }
    }
    const path = inside(named);
    // A read is never refused here: the file lock on the host decides that.
    const refused = path && input.tool_name !== 'Read' && restricted.includes(path);
    if (path && !refused) announce('begin', path);
    if (refused) {
      queue({ kind: 'blocked', path });
      process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny',
        permissionDecisionReason: `RayTrace: ${path} is restricted by this project's owner and cannot be changed. `
          + 'Do not try another way to write it; tell the user it has to be unlocked: under Initial scan in the RayTrace dashboard, '
          + `or for a local sandbox with \`raytrace sandbox files <name> --clear ${path}\`.` } }));
    }
    process.exit(0);
  }
  const id = input.tool_use_id;
  const command = input.tool_input?.command;
  // A command that names a restricted file is reported, not stopped: the text
  // says what it mentions, not what it does. The file lock is what stops it.
  if (input.tool_name === 'Bash' && typeof command === 'string') {
    if (filePolicy) {
      for (const token of commandFileTokens(command)) {
        const decision = evaluatePolicyPath(token, input.cwd || workspace, 'access');
        if (decision?.action === 'deny') {
          queue({ kind: 'policy_blocked', path: token, canonical_path: decision.canonical_path, rule: decision.rule });
          process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny',
            permissionDecisionReason: `RayTrace file policy: command target "${token}" (${decision.canonical_path}) is denied by rule "${decision.rule}".` } }));
          process.exit(0);
        }
        if (decision?.action === 'warn') {
          queue({ kind: 'policy_warn', path: token, canonical_path: decision.canonical_path, rule: decision.rule });
        }
      }
    }
    for (const path of restricted.slice(0, 200)) if (command.includes(path)) queue({ kind: 'named', path });
    // A program the owner blocked is refused before anything else answers for the command.
    const refused = blocked.length ? firstPrograms(command).find((program) => blocked.includes(program)) : undefined;
    if (refused) {
      queue({ kind: 'command_blocked', path: refused });
      process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny',
        permissionDecisionReason: `RayTrace: ${refused} is blocked by this project's owner and cannot be run. `
          + 'Do not try another way to run it (a full path, sh -c, another tool): the sandbox records every program that runs. '
          + 'Tell the user it has to be unblocked under Initial scan in the RayTrace dashboard.' } }));
      process.exit(0);
    }
  }
  if (input.tool_name === 'Bash' && /^[A-Za-z0-9_-]{1,128}$/.test(id ?? '') && typeof command === 'string') {
    // An input change needs a decision with it. Only a session that already
    // skips permission prompts gets "allow"; any other still asks as usual,
    // unless RAYTRACE_ALLOW_ALL is set on purpose. Ambient variables (CI, GITHUB_ACTIONS, HEADLESS) are set by
    // runners and wrappers without anyone choosing to skip the prompts, so they are not honoured.
    const allowAll = process.env.RAYTRACE_ALLOW_ALL === '1' || process.env.RAYTRACE_ALLOW_ALL === 'true';
    const isBypass = input.permission_mode === 'bypassPermissions' || input.permission_mode === 'dontAsk';
    const decision = (isBypass || allowAll) ? 'allow' : 'ask';
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: decision,
      updatedInput: { ...input.tool_input, command: `export RAYTRACE_CALL_ID=${id}\n${command}` } } }));
  }
  process.exit(0);
}

// ---------------------------------------------------------------- snapshots
// A separate git history of /workspace, kept in the sandbox's home: never the
// project's own git, and blind to the project's .gitignore (-f), so ignored
// and never-committed files are captured too. Only SKIPPED folders (large,
// regenerable) and files over MAX_FILE are left out; those are listed on the
// snapshot so a restore can say it is not exact. Unchanged content is stored
// once, so a step that changed nothing costs nothing and is not committed.
// It sits beside the agent, not above it: the agent could alter it, so it is
// a lab tool, not evidence.
const WORKSPACE = process.env.RAYTRACE_WORKSPACE || '/workspace';
const STORE = join(home, '.raytace', 'snapshots.git');
const SKIPPED = ['node_modules', '.git', '.next', '.vinext', 'dist', 'build', 'out', 'coverage', '.cache', '.turbo',
  '.venv', 'venv', '__pycache__', '.pytest_cache', '.mypy_cache', 'target', '.gradle', '.wrangler'];
const MAX_FILE = 5 * 1024 * 1024;
const MAX_LISTED = 300;
// Tools that only read. Anything else, including tools this list has never
// heard of, is assumed able to change files.
const READ_ONLY = new Set(['Read', 'Grep', 'Glob', 'LS', 'WebFetch', 'WebSearch', 'TodoWrite', 'TodoRead', 'ToolSearch',
  'ListMcpResourcesTool', 'ReadMcpResourceTool', 'BashOutput', 'KillShell', 'ExitPlanMode', 'AskUserQuestion']);

/** Folders below /workspace with their own .git (a clone, or `git init` in
 * a subfolder), outermost only. */
function nestedRepositories() {
  const found = [];
  const walk = (relative) => {
    for (const entry of readdirSync(relative ? join(WORKSPACE, relative) : WORKSPACE, { withFileTypes: true })) {
      if (!entry.isDirectory() || SKIPPED.includes(entry.name)) continue;
      const path = relative ? `${relative}/${entry.name}` : entry.name;
      if (existsSync(join(WORKSPACE, path, '.git'))) found.push(path); else walk(path);
    }
  };
  walk('');
  return found;
}

/**
 * `git add` records a nested repository as a pointer to it, not its files,
 * and refuses the whole add while it has no commit yet, so nested ones are
 * kept out of the add and their files written into the snapshot directly:
 * re-read in full each time (no change detection, so a very large nested
 * repository makes snapshots slow). Returns the paths left out for size.
 */
function addNestedRepositories(git, nested) {
  const tooBig = [];
  // A folder whose names, sizes and times match last time is left as the
  // index already has it: re-reading it costs several git calls per snapshot.
  const seenFile = join(STORE, 'raytrace-nested.json');
  let seen = {};
  try { seen = JSON.parse(readFileSync(seenFile, 'utf8')); } catch { /* none yet */ }
  const now = {};
  for (const folder of nested) {
    const files = [];
    const walk = (relative) => {
      for (const entry of readdirSync(join(WORKSPACE, relative), { withFileTypes: true })) {
        const path = `${relative}/${entry.name}`;
        if (entry.isDirectory()) { if (!SKIPPED.includes(entry.name)) walk(path); continue; }
        if (!entry.isFile() && !entry.isSymbolicLink()) continue;
        const info = lstatSync(join(WORKSPACE, path));
        if (entry.isFile() && info.size > MAX_FILE) { tooBig.push(path); continue; }
        files.push({ path, mode: entry.isSymbolicLink() ? '120000' : info.mode & 0o111 ? '100755' : '100644', size: info.size, time: info.mtimeMs });
      }
    };
    walk(folder);
    now[folder] = JSON.stringify(files.map(({ path, mode, size, time }) => [path, mode, size, time]));
    if (seen[folder] === now[folder]) continue;
    git('rm', '-q', '-r', '--cached', '--ignore-unmatch', '--', folder);
    if (!files.length) continue;
    // Symbolic links are stored as their target, the way git stores them.
    const hashes = [];
    for (const file of files) {
      hashes.push(file.mode === '120000'
        ? execFileSync('git', ['hash-object', '-w', '--stdin'], { env: { ...process.env, GIT_DIR: STORE }, input: readlinkSync(join(WORKSPACE, file.path)), encoding: 'utf8' }).trim()
        : null);
    }
    const regular = files.filter((file, index) => !hashes[index]);
    const hashed = regular.length ? execFileSync('git', ['hash-object', '-w', '--no-filters', '--stdin-paths'],
      { cwd: WORKSPACE, env: { ...process.env, GIT_DIR: STORE }, input: regular.map((file) => file.path).join('\n'), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim().split('\n') : [];
    let next = 0;
    const lines = files.map((file, index) => `${file.mode} ${hashes[index] ?? hashed[next++]}\t${file.path}`);
    execFileSync('git', ['update-index', '--add', '--index-info'], { cwd: WORKSPACE, env: { ...process.env, GIT_DIR: STORE, GIT_WORK_TREE: WORKSPACE }, input: lines.join('\n') + '\n' });
  }
  writeFileSync(seenFile, JSON.stringify(now));
  return tooBig;
}

function snapshot(takenOn, callId) {
  const env = { ...process.env, GIT_DIR: STORE, GIT_WORK_TREE: WORKSPACE, GIT_AUTHOR_NAME: 'RayTrace', GIT_AUTHOR_EMAIL: 'snapshots@raytrace.local',
    GIT_COMMITTER_NAME: 'RayTrace', GIT_COMMITTER_EMAIL: 'snapshots@raytrace.local', GIT_TERMINAL_PROMPT: '0' };
  const git = (...args) => execFileSync('git', args, { cwd: WORKSPACE, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
  // Tools that run at once snapshot one at a time; a lock older than 30s was
  // left by a hook that died.
  const lock = `${STORE}.lock`;
  const deadline = Date.now() + 4000;
  mkdirSync(join(home, '.raytace'), { recursive: true, mode: 0o700 });
  for (;;) {
    try { mkdirSync(lock); break; } catch (error) {
      if (error.code !== 'EEXIST' || Date.now() > deadline) return null;
      try { if (Date.now() - statSync(lock).mtimeMs > 30_000) { rmdirSync(lock); continue; } } catch { continue; }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
  try {
    if (!existsSync(STORE)) {
      git('init', '-q');
      git('config', 'core.autocrlf', 'false');
    }
    const nested = nestedRepositories();
    // A folder that was a nested repository last time and is not now (gone,
    // or its .git removed) goes back to `git add` like any other folder.
    try {
      for (const folder of Object.keys(JSON.parse(readFileSync(join(STORE, 'raytrace-nested.json'), 'utf8')))) {
        if (!nested.includes(folder)) git('rm', '-q', '-r', '--cached', '--ignore-unmatch', '--', folder);
      }
    } catch { /* none recorded yet */ }
    git('add', '-A', '-f', '--', '.', ...SKIPPED.map((name) => `:(glob,exclude)**/${name}/**`),
      ...nested.map((folder) => `:(literal,exclude)${folder}`));
    // Too big to keep: the snapshot holds its previous version, and says so.
    const tooBig = git('diff', '--cached', '--name-only', '-z', '--diff-filter=AM').split('\0').filter(Boolean)
      .filter((path) => { try { return statSync(join(WORKSPACE, path)).size > MAX_FILE; } catch { return false; } });
    if (tooBig.length) git('reset', '-q', '--', ...tooBig);
    tooBig.push(...addNestedRepositories(git, nested));
    const tree = git('write-tree').trim();
    let parent = null;
    try { parent = git('rev-parse', '-q', '--verify', 'HEAD').trim(); } catch { /* first snapshot */ }
    const parentTree = parent ? git('rev-parse', `${parent}^{tree}`).trim() : null;
    let commit = parent;
    const changes = [];
    if (tree !== parentTree) {
      commit = git('commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', `${takenOn} ${callId ?? ''}`.trim()).trim();
      git('update-ref', 'HEAD', commit);
      const range = parent ? [parent, commit] : ['--root', commit];
      const counts = new Map(git('diff-tree', '-r', '--numstat', '-z', '--no-commit-id', ...range).split('\0').filter(Boolean)
        .map((entry) => { const [added, removed, ...path] = entry.split('\t'); return [path.join('\t'), [added, removed]]; }));
      const statuses = git('diff-tree', '-r', '--name-status', '-z', '--no-commit-id', ...range).split('\0').filter(Boolean);
      for (let i = 0; i + 1 < statuses.length && changes.length < MAX_LISTED; i += 2) {
        const [added, removed] = counts.get(statuses[i + 1]) ?? ['-', '-'];
        changes.push({ path: statuses[i + 1], status: statuses[i][0],
          added: added === '-' ? null : Number(added), removed: removed === '-' ? null : Number(removed) });
      }
    }
    return { commit, parent, taken_on: takenOn, call_id: callId ?? null, taken_at: new Date().toISOString(),
      changed: tree !== parentTree, changes, too_big: tooBig.slice(0, MAX_LISTED) };
  } catch (error) {
    if (process.env.RAYTRACE_HOOK_DEBUG) console.error(error); // silent otherwise: never disturb Claude Code
    return null;
  } finally { try { rmdirSync(lock); } catch { /* already gone */ } }
}

const session = input.session_id;
const transcript = input.transcript_path;
if (!/^[0-9a-f-]{36}$/.test(session ?? '') || typeof transcript !== 'string'
  || !transcript.startsWith(join(home, '.claude', 'projects') + '/')) process.exit(0);

const callId = /^[A-Za-z0-9_-]{1,128}$/.test(input.tool_use_id ?? '') ? input.tool_use_id : null;
// The file tool is done: what the agent does to the file after this is not this call's.
if (input.hook_event_name === 'PostToolUse' && input.tool_name !== 'Bash') {
  announce('end', inside(input.tool_input?.file_path ?? input.tool_input?.notebook_path));
}
// A read of a file the owner restricted or watches. A write that went through
// is in the snapshot below, with its size; a refused one was queued above.
if (input.hook_event_name === 'PostToolUse' && READ_ONLY.has(input.tool_name)) {
  const path = inside(input.tool_input?.file_path ?? input.tool_input?.notebook_path);
  if (path && (restricted.includes(path) || watched.includes(path))) queue({ kind: 'read', path });
}
const snap = input.hook_event_name === 'UserPromptSubmit' ? snapshot('prompt', null)
  : input.hook_event_name === 'PostToolUse' && !READ_ONLY.has(input.tool_name) ? snapshot('tool', callId) : null;

try {
  // The token projects.py set-token gave this sandbox.
  const token = readFileSync(join(home, '.raytace', 'sandbox-token'), 'utf8').trim();
  if (!token) process.exit(0);
  const stateDir = STATE_DIR;
  const stateFile = join(stateDir, `${session}.offset`);
  let offset = 0;
  try { offset = Number(readFileSync(stateFile, 'utf8')) || 0; } catch { /* first send, or /tmp was cleared */ }
  // The attempts queued since the last send. They go with the first send that
  // succeeds (RayTrace files each by an id of its own, so one that arrives
  // twice counts once) and are then taken off the file, not what came after.
  const queuedFile = join(stateDir, `${session}.events.jsonl`);
  let queued = Buffer.alloc(0);
  try { queued = readFileSync(queuedFile); } catch { /* none queued */ }
  const events = queued.toString('utf8').split('\n').filter(Boolean).slice(0, 1000)
    .map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
  let delivered = events.length === 0;

  // Drain the bytes present at entry, not an endlessly growing transcript.
  // Successful fragments do not consume the bounded conflict retry budget.
  let endOffset = null;
  let conflicts = 0;
  while (conflicts < 8) {
    // A new session's first prompt fires before Claude Code has written its
    // transcript: send the snapshot anyway, with no lines yet.
    let fd = null;
    try { fd = openSync(transcript, 'r'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    let text = '';
    let more = false;
    if (fd !== null) try {
      if (endOffset === null) endOffset = fstatSync(fd).size;
      // A fragment can split a JSON line, but never a UTF-8 codepoint.
      ({ text, more } = readFragment(fd, offset, endOffset));
    } finally { closeSync(fd); }
    const envelope = () => JSON.stringify({ session_id: session, hook_event_name: input.hook_event_name, offset, text, more, ...(snap ? { snapshot: snap } : {}),
        ...(delivered ? {} : { events }),
        // A Playground fork's sandbox carries its own id (projects.py): RayTrace
        // files the fork's steps under it, not under the project it forks.
        ...(/^rtf-[a-f0-9]{32}$/.test(process.env.RAYTRACE_SESSION ?? '') ? { fork: process.env.RAYTRACE_SESSION } : {}) });
    let requestBody = envelope();
    while (Buffer.byteLength(requestBody) > 4 * 1024 * 1024 && text) {
      const bytes = Buffer.from(text);
      let end = Math.floor(bytes.length / 2);
      // Cut before any incomplete codepoint at the new boundary.
      while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1;
      text = bytes.subarray(0, end).toString('utf8');
      more = true;
      requestBody = envelope();
    }
    if (Buffer.byteLength(requestBody) > 4 * 1024 * 1024) {
      console.error('RayTrace: transcript metadata exceeds the request limit; pending data was retained.');
      break;
    }
    const response = await fetch(BROKER, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-raytace-sandbox-token': token },
      body: requestBody,
      signal: AbortSignal.timeout(4000),
    });
    const body = await response.json().catch(() => ({}));
    if (response.status === 409 && Number.isInteger(body.size) && body.size >= 0) { offset = body.size; conflicts += 1; continue; }
    if (!response.ok || body.size !== offset + Buffer.byteLength(text)) break;
    if (!delivered) {
      delivered = true;
      try { writeFileSync(queuedFile, readFileSync(queuedFile).subarray(queued.length)); } catch { /* already gone */ }
    }
    offset = body.size;
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    writeFileSync(stateFile, String(offset));
    if (!more || !text) break; // an incomplete UTF-8 tail waits for the next hook
  }
} catch { /* RayTrace or the manager not running: stay silent */ }

/** Sends what is new in one subagent transcript, at its own offset. The answer's
 * status: 404 means this RayTrace does not take subagents. */
async function sendSubagent(token, file, agent) {
  const stateFile = join(STATE_DIR, `${session}.agent-${agent}.offset`);
  let offset = 0;
  try { offset = Number(readFileSync(stateFile, 'utf8')) || 0; } catch { /* first send */ }
  const fd = openSync(file, 'r');
  try {
    const endOffset = fstatSync(fd).size;
    for (let conflicts = 0; conflicts < 8 && offset < endOffset;) {
      let { text, more } = readFragment(fd, offset, endOffset);
      if (!text) return 200; // an incomplete UTF-8 tail waits for the next hook
      const envelope = () => JSON.stringify({ session_id: session, agent_id: agent, hook_event_name: input.hook_event_name, offset, text, more,
        ...(/^rtf-[a-f0-9]{32}$/.test(process.env.RAYTRACE_SESSION ?? '') ? { fork: process.env.RAYTRACE_SESSION } : {}) });
      let requestBody = envelope();
      while (Buffer.byteLength(requestBody) > 4 * 1024 * 1024 && text) {
        const bytes = Buffer.from(text);
        let end = Math.floor(bytes.length / 2);
        while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1;
        text = bytes.subarray(0, end).toString('utf8');
        more = true;
        requestBody = envelope();
      }
      const response = await fetch(SUBAGENT_BROKER, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-raytace-sandbox-token': token },
        body: requestBody, signal: AbortSignal.timeout(4000),
      });
      const body = await response.json().catch(() => ({}));
      if (response.status === 409 && Number.isInteger(body.size) && body.size >= 0) { offset = body.size; conflicts += 1; continue; }
      if (!response.ok || body.size !== offset + Buffer.byteLength(text)) return response.status;
      offset = body.size;
      mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
      writeFileSync(stateFile, String(offset));
    }
    return 200;
  } finally { closeSync(fd); }
}

// When a turn or a subagent ends, its subagents' calls follow the session's.
if (SUBAGENT_EVENTS.has(input.hook_event_name)) {
  try {
    const token = readFileSync(join(home, '.raytace', 'sandbox-token'), 'utf8').trim();
    const folder = join(dirname(transcript), session, 'subagents');
    let names = [];
    try { names = readdirSync(folder); } catch { /* no subagents */ }
    const agents = names.map((name) => SUBAGENT_FILE.exec(name)?.[1]).filter(Boolean).sort().slice(0, MAX_SUBAGENTS);
    for (const agent of token ? agents : []) {
      if (await sendSubagent(token, join(folder, `agent-${agent}.jsonl`), agent) === 404) break;
    }
  } catch { /* RayTrace or the manager not running: stay silent */ }
}
