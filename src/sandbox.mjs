// `raytrace sandbox`: cloud sandboxes, through RayTrace's API
// (https://api.raytracer.si; RAYTRACE_API_URL points elsewhere), or with
// --local on this machine (local-sandbox.mjs). A local sandbox's id is
// recognised wherever an id is given, so connect/stop/destroy need no flag.
//
// The project is packed here, so files that must stay on this machine never
// leave it, then uploaded once; RayTrace creates an isolated sandbox from it
// that records its Claude Code sessions. Requests carry your `raytrace auth
// login` token; RAYTRACE_API_KEY overrides it for a server running without
// accounts (development).
import { describeModel, modelFields, modelHeaders } from './models.mjs';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, statSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { account } from './auth.mjs';
import { api, call, ApiError, unreachable } from './api.mjs';
import { betaEnds, betaStatus, formatCreditDeadline } from './beta.mjs';
import { ask, confirm, interactive } from './prompt.mjs';
import * as local from './local-sandbox.mjs';
import { AGENTS } from './agents.mjs';
import { ACCOUNT_URL, connectScript, githubRepo, localRepo, pushPrefix } from './github.mjs';

const say = (line = '') => console.log(line);

export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.exitCode = 2;
  }
}

const VALID_INHERIT_SCOPES = new Set(['workspace', 'env', 'secrets', 'auth', 'none']);

/** Parses exact-set `--inherit <scopes>` semantics for `raytrace sandbox create --from <parent>`.
 * - Omitted: defaults to `workspace,env` (or `env` only with `--empty`).
 * - Provided: exact set (replaces defaults).
 * - Rejects `--empty` + `workspace`, `none` + any other scope, unknown scopes, and `secrets` on `--local` with exit code 2. */
export function parseInheritScopes({ inherit, empty = false, local: isLocalMode = false } = {}) {
  if (inherit === undefined || inherit === null) {
    return { workspace: !empty, env: true, secrets: false, auth: false };
  }
  const raw = Array.isArray(inherit) ? inherit.join(',') : String(inherit);
  const parts = raw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (!parts.length) {
    throw new UsageError('--inherit requires at least one scope: workspace, env, secrets, auth, or none.');
  }
  const seen = new Set();
  for (const scope of parts) {
    if (!VALID_INHERIT_SCOPES.has(scope)) {
      throw new UsageError(`Unknown --inherit scope "${scope}". Choose from: workspace, env, secrets, auth, none.`);
    }
    seen.add(scope);
  }
  if (seen.has('none') && seen.size > 1) {
    throw new UsageError('--inherit none cannot be combined with any other scope.');
  }
  if (empty && seen.has('workspace')) {
    throw new UsageError('--empty cannot be combined with --inherit workspace.');
  }
  if (isLocalMode && seen.has('secrets')) {
    throw new UsageError('Env profiles (secrets) apply to cloud sandboxes only; omit secrets when using --local.');
  }
  if (seen.has('none')) {
    return { workspace: false, env: false, secrets: false, auth: false };
  }
  return {
    workspace: seen.has('workspace'),
    env: seen.has('env'),
    secrets: seen.has('secrets'),
    auth: seen.has('auth'),
  };
}
// What one project upload may be. RayTrace's API holds the dashboard's folder
// upload to the same numbers and checks them again; saying so here saves the upload.
const MIB = 1024 * 1024;
const MAX_FILE = 25 * MIB;      // any one file
const MAX_BYTES = 200 * MIB;    // all files, before compression
const MAX_FILES = 20_000;
const MAX_ARCHIVE = 100 * MIB;  // the packed upload
const ID = /^rtp-[a-f0-9]{32}$/;

// Never packed: version control, dependencies and build output (rebuilt in the
// sandbox), and files that usually hold credentials.
const EXCLUDED = new Set(['.git', '.raytace', '.raytrace', '.ssh', '.aws', '.azure', '.config', '.claude', 'node_modules', '.venv',
  '__pycache__', '.next', '.vinext', 'dist', 'coverage', '.wrangler', '.DS_Store']);
// Lowercase only: packable() compares the lowercased file name.
const SECRET_NAMES = new Set([
  '.npmrc', '.netrc', '.pypirc', '.htpasswd', '.dockercfg', '.git-credentials', 'credentials', 'credentials.json', 'credentials.ini',
  'auth.json', 'service-account.json', 'service_account.json', 'serviceaccountkey.json',
  'client_secret.json', 'client_secrets.json', 'token.json', 'id_rsa', 'id_dsa', 'id_ecdsa',
  'id_ed25519', 'id_ecdsa_sk', 'id_ed25519_sk', 'known_hosts',
]);
const SECRET_EXTENSIONS = /\.(pem|key|p12|pfx)$/i;

export function packable(path) {
  const parts = path.split('/');
  const name = parts.at(-1);
  const lower = name.toLowerCase();
  return !parts.some((part) => EXCLUDED.has(part) || part === '..') && !path.startsWith('/')
    && !lower.startsWith('.env') && !lower.startsWith('.secret')
    && !SECRET_EXTENSIONS.test(name) && !SECRET_NAMES.has(lower);
}

/** The project's files git would track, minus what must not leave this machine. */
function projectFiles(root) {
  const listed = spawnSync('git', ['-C', root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], { maxBuffer: 256 * 1024 * 1024 });
  if (listed.status !== 0) throw new Error(`${root} is not a Git repository. Run this from inside one.`);
  const files = []; const skipped = []; const large = []; let total = 0;
  for (const name of [...new Set(listed.stdout.toString().split('\0').filter(Boolean))].sort()) {
    let stat;
    try { stat = lstatSync(join(root, name)); } catch { continue; } // deleted, still in the index
    if (!packable(name) || !stat.isFile()) { skipped.push(name); continue; } // symlinks too
    if (stat.size > MAX_FILE) { large.push(`${name} (${Math.round(stat.size / MIB)} MiB)`); continue; }
    total += stat.size;
    files.push(name);
  }
  // Refused, never trimmed: a project missing its large files would not be the project.
  if (large.length) {
    throw new Error(`${large.length === 1 ? 'This file is' : 'These files are'} over ${MAX_FILE / MIB} MiB, the most one file may be:\n  `
      + `${large.slice(0, 10).join('\n  ')}${large.length > 10 ? `\n  ... and ${large.length - 10} more` : ''}\nAdd ${large.length === 1 ? 'it' : 'them'} to .gitignore (or remove ${large.length === 1 ? 'it' : 'them'}), then try again.`);
  }
  if (files.length > MAX_FILES) throw new Error(`The project has ${files.length.toLocaleString()} files; the most is ${MAX_FILES.toLocaleString()}. Add generated files to .gitignore first.`);
  if (total > MAX_BYTES) throw new Error(`The project is ${Math.round(total / MIB)} MiB; the most is ${MAX_BYTES / MIB} MiB. Add large generated files to .gitignore first.`);
  return { files, skipped, total };
}

function pack(root, files) {
  return new Promise((resolve, reject) => {
    // Extended attributes stay here: macOS tags nearly every file (com.apple.provenance),
    // and bsdtar would also add AppleDouble files for them.
    const mac = process.platform === 'darwin' ? ['--no-mac-metadata', '--no-xattrs'] : [];
    const tar = spawn('tar', ['-czf', '-', ...mac, '--no-recursion', '--null', '-T', '-'],
      { cwd: root, env: { ...process.env, COPYFILE_DISABLE: '1' }, stdio: ['pipe', 'pipe', 'pipe'] });
    const chunks = []; let error = '';
    tar.stdout.on('data', (chunk) => chunks.push(chunk));
    tar.stderr.on('data', (chunk) => { error += chunk; });
    tar.on('error', reject);
    tar.on('close', (code) => code === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error(`tar failed: ${error.trim()}`)));
    tar.stdin.end(files.map((name) => `${name}\0`).join(''));
  });
}

/** The signed-in workspace's cloud sandboxes, minus deleted ones. */
export async function liveSandboxes() {
  return (await call('GET', '/v1/sandboxes')).filter((box) => box.status !== 'deleted');
}

export function checkId(id) {
  if (!ID.test(id)) throw new Error(`Not a sandbox id: ${id}`);
  return id;
}

export async function pickId(id) {
  if (id) return checkId(id);
  const live = await liveSandboxes();
  if (live.length === 1) return live[0].id;
  throw new Error(live.length ? 'More than one sandbox; name one (raytrace sandbox list).'
    : `No sandboxes${account() ? ` in ${account()}'s workspace` : ''} yet: raytrace sandbox create`);
}

/** The top of the Git repository holding `dir`, or null. */
export function repoRoot(dir = process.cwd()) {
  const top = spawnSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' });
  return top.status === 0 ? top.stdout.trim() : null;
}

/** The files of the repository at `root` that may be uploaded, checked against the limits. */
export function listProject(root) {
  const project = projectFiles(root);
  if (!project.files.length) throw new Error('Nothing to upload.');
  return project;
}

/** Pack listed files into the gzip archive a sandbox is created from. */
export async function packArchive(root, files) {
  const archive = await pack(root, files);
  if (archive.length > MAX_ARCHIVE) throw new Error(`The packed project is ${Math.round(archive.length / MIB)} MiB; the most is ${MAX_ARCHIVE / MIB} MiB.`);
  return archive;
}

/** What beta credit does for the next cloud sandbox: 'use' it, it has
 * 'expired' (unused, past its hard 3 days), or 'none'. Credit is consumed by
 * the first cloud sandbox created after redemption. An older backend (or no
 * entitlement) never blocks a plain one, so no answer means 'none'; the
 * create call surfaces any real auth/network failure. */
export async function creditPlan() {
  let beta;
  try { beta = await betaStatus(); } catch { return { plan: 'none', beta: null }; }
  const deadlinePassed = betaEnds(beta) && Date.parse(betaEnds(beta)) <= Date.now();
  if (beta && !beta.sandbox_consumed && deadlinePassed && (beta.entitled || beta.credit_usd)) return { plan: 'expired', beta };
  if (beta?.entitled && !beta.sandbox_consumed) return { plan: 'use', beta };
  return { plan: 'none', beta };
}

const SANDBOX_SIZES = ['small', 'medium', 'large'];
const EGRESS_POLICY_SCRIPT = fileURLToPath(new URL('../worker/sandbox/egress_policy.py', import.meta.url));

function validateEgressYamlFallback(rawYaml, source) {
  const lines = rawYaml.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^\t/.test(line)) {
      throw new UsageError(`Invalid egress policy (${source}): Malformed YAML at line ${i + 1}: tabs are not allowed in indentation`);
    }
  }
  const modeMatch = rawYaml.match(/^\s*mode\s*:\s*([^\s#]+)/m);
  if (modeMatch && !['enforce', 'audit'].includes(modeMatch[1].replace(/^['"]|['"]$/g, ''))) {
    throw new UsageError(`Invalid egress policy (${source}): Invalid mode ${modeMatch[1]}: expected 'enforce' or 'audit'`);
  }
  const defaultMatch = rawYaml.match(/^\s*default\s*:\s*([^\s#]+)/m);
  if (defaultMatch && !['allow', 'deny'].includes(defaultMatch[1].replace(/^['"]|['"]$/g, ''))) {
    throw new UsageError(`Invalid egress policy (${source}): Invalid default ${defaultMatch[1]}: expected 'allow' or 'deny'`);
  }
  return null;
}

/**
 * Discovers and validates an egress firewall policy from `--egress <file>` or
 * `<repoRoot>/.raytrace/egress.yaml`. Returns `{ source, rawYaml, policy }` or `null`.
 */
export function resolveEgressPolicy({ egressFile = null, root = null } = {}) {
  let target = null;
  if (egressFile !== null && egressFile !== undefined) {
    const trimmed = String(egressFile).trim();
    if (!trimmed) throw new UsageError('--egress requires a path to a YAML policy file.');
    target = resolve(trimmed);
    let st;
    try { st = statSync(target); } catch { st = null; }
    if (!st || !st.isFile()) {
      throw new UsageError(`Egress policy file not found: ${egressFile}`);
    }
  } else if (root) {
    const candidate = join(root, '.raytrace', 'egress.yaml');
    if (!existsSync(candidate)) return null;
    let st;
    try { st = statSync(candidate); } catch { st = null; }
    if (!st || !st.isFile()) {
      throw new UsageError(`Egress policy path is not a file: ${candidate}`);
    }
    target = candidate;
  } else {
    return null;
  }

  const rawYaml = readFileSync(target, 'utf8');
  let validated = null;
  let ranPython = false;
  for (const py of ['python3', 'python']) {
    const res = spawnSync(py, ['-B', EGRESS_POLICY_SCRIPT, '--validate', '-'], {
      input: rawYaml,
      encoding: 'utf8',
      timeout: 10_000,
    });
    if (res.error && res.error.code === 'ENOENT') continue;
    if (res.error) throw res.error;
    ranPython = true;
    if (res.status !== 0) {
      const detail = (res.stderr || res.stdout || 'Invalid egress policy').trim().replace(/^Invalid egress policy:\s*/i, '');
      throw new UsageError(`Invalid egress policy (${target}): ${detail}`);
    }
    validated = JSON.parse(res.stdout.trim());
    break;
  }
  if (!ranPython) {
    validated = validateEgressYamlFallback(rawYaml, target);
  }
  return { source: target, rawYaml, policy: validated };
}

export function validateSize(raw) {
  if (raw == null || raw === '') return null;
  const size = String(raw).trim().toLowerCase();
  if (!SANDBOX_SIZES.includes(size)) {
    throw new Error(`Invalid sandbox size "${raw}". Choose one of: ${SANDBOX_SIZES.join(', ')}.`);
  }
  return size;
}

export function formatActionError(error) {
  if (!(error instanceof ApiError)) return error;
  const code = error.data?.code;
  const url = error.data?.topup_url || 'https://raytracer.si/account.html';
  if (error.status === 402 && code === 'recording_plan_required') {
    return new ApiError(`${error.message}\nUpgrade to a recording plan first: ${url}`, { status: error.status, data: error.data });
  }
  if (error.status === 402 && code === 'insufficient_balance') {
    return new ApiError(`${error.message}\nTop up sandbox credits at: ${url}`, { status: error.status, data: error.data });
  }
  if (error.status === 503 && code === 'no_capacity') {
    return new ApiError(`${error.message} Try a smaller --size or retry shortly.`, { status: error.status, data: error.data });
  }
  return error;
}

/** Builds a multipart/form-data payload carrying JSON `metadata` and `.tar.gz` `archive`. */
export function buildMultipartUpload(metadata, archive) {
  const boundary = `----RayTraceBoundary${randomBytes(12).toString('hex')}`;
  const head1 = Buffer.from(
    `--${boundary}\r\n`
    + 'Content-Disposition: form-data; name="metadata"; filename="metadata.json"\r\n'
    + 'Content-Type: application/json\r\n\r\n'
    + JSON.stringify(metadata)
    + '\r\n',
    'utf8',
  );
  const head2 = Buffer.from(
    `--${boundary}\r\n`
    + 'Content-Disposition: form-data; name="archive"; filename="project.tar.gz"\r\n'
    + 'Content-Type: application/gzip\r\n\r\n',
    'utf8',
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    body: Buffer.concat([head1, head2, Buffer.from(archive), tail]),
  };
}

/** Create a cloud sandbox from a packed project (or empty JSON body when `archive` is null
 * and `master` is provided). A credit refusal comes back as an ApiError. */
export function upload(archive, name, useCredit, size = null, envProfile = null, master = null, model = {}, egressPolicy = null) {
  const cleanName = name.replace(/[^A-Za-z0-9._ -]/g, '-').slice(0, 100);
  if (!archive) {
    const metadata = {
      name: cleanName,
      ...(size ? { size } : {}),
      ...(master ? { master } : {}),
      ...(envProfile ? { env_profile: envProfile } : {}),
      ...(useCredit ? { beta_credit: true } : {}),
      ...(egressPolicy ? { egress_policy: egressPolicy.rawYaml } : {}),
      ...model,
    };
    return call('POST', '/v1/sandboxes', { body: JSON.stringify(metadata), headers: JSON_HEADERS });
  }
  if (envProfile || master || egressPolicy) {
    const metadata = {
      name: cleanName,
      ...(size ? { size } : {}),
      ...(master ? { master } : {}),
      ...(envProfile ? { env_profile: envProfile } : {}),
      ...(useCredit ? { beta_credit: true } : {}),
      ...(egressPolicy ? { egress_policy: egressPolicy.rawYaml } : {}),
      ...model,
    };
    const { contentType, body } = buildMultipartUpload(metadata, archive);
    return call('POST', '/v1/sandboxes', { body, headers: { 'content-type': contentType } });
  }
  const headers = { 'content-type': 'application/gzip', 'x-raytrace-name': cleanName, ...modelHeaders(model) };
  if (size) headers['x-raytrace-size'] = size;
  if (useCredit) headers['x-raytrace-beta-credit'] = '1';
  return call('POST', '/v1/sandboxes', { body: archive, headers });
}

/** The API refused the credit: 409 already used on another sandbox, 410 expired. */
export const isCreditRefusal = (error) => error instanceof ApiError && [409, 410].includes(error.status);

// ------------------------------------------------------- GitHub (src/github.mjs)

const JSON_HEADERS = { 'content-type': 'application/json' };

/** An API refusal about repositories, worded for this command line. */
function repoError(error) {
  if (!(error instanceof ApiError)) return error;
  if (error.status === 404 && error.message === 'Not found') return new Error('This RayTrace server does not support GitHub repositories yet.');
  if (/account page/.test(error.message)) return new ApiError(`${error.message}\nAccount page: ${ACCOUNT_URL}`, { status: error.status, data: error.data });
  return error;
}

async function attachedRepos(id) {
  try { return (await call('GET', `/v1/sandboxes/${id}/repos`)).repos || []; } catch (error) { throw repoError(error); }
}

async function setRepos(id, repos) {
  try { return (await call('PUT', `/v1/sandboxes/${id}/repos`, { body: JSON.stringify({ repos }), headers: JSON_HEADERS })).repos || []; }
  catch (error) { throw repoError(error); }
}

const COMMAND_DONE = new Set(['completed', 'cancelled', 'timed_out', 'interrupted']);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** Runs `command` in a cloud sandbox and waits for its result (the command API the SDKs' exec uses). */
export async function runInSandbox(id, command, { timeoutSeconds = 300, pollMs = 1000 } = {}) {
  const body = JSON.stringify({ command, timeout_seconds: timeoutSeconds, request_id: `req_${randomBytes(12).toString('hex')}` });
  let job = await call('POST', `/v1/sandboxes/${id}/commands`, { body, headers: JSON_HEADERS });
  // An interrupted command whose host could not be reached may still be running: its answer is not final yet.
  while (!COMMAND_DONE.has(job.state) || job.recovery_pending) {
    await sleep(pollMs);
    job = await call('GET', `/v1/sandboxes/${id}/commands/${job.command_id}`);
  }
  return job;
}

/** The commit and branch to line a sandbox up with, when it is connected to the repository this command runs in. */
function hereFor(repo) {
  const root = repoRoot();
  const here = root ? localRepo(root) : {};
  return here.repo && here.repo.toLowerCase() === repo.toLowerCase() ? { commit: here.commit, ref: here.ref } : {};
}

/** Extracts the `owner/name` string from either a bare string or `{ repo, mode }` object. */
export function repoNameOf(entry) {
  if (typeof entry === 'string') return entry;
  if (entry && typeof entry === 'object' && typeof entry.repo === 'string') return entry.repo;
  return '';
}

/** Normalizes an attached repo entry into `{ repo, mode }`. */
function normalizeRepoEntry(entry) {
  if (typeof entry === 'string') return { repo: entry, mode: 'write' };
  return { repo: entry.repo, mode: entry.mode === 'read' ? 'read' : 'write' };
}

/** Parses `owner/name`, `owner/name:read`, `owner/name:write`, or a GitHub URL. */
export function parseRepoSpec(spec) {
  const raw = String(spec ?? '').trim();
  const modeMatch = raw.match(/^(.*):(read|write)$/i);
  if (modeMatch) {
    const repo = githubRepo(modeMatch[1]);
    if (repo) return { repo, mode: modeMatch[2].toLowerCase() };
  }
  const repo = githubRepo(raw);
  if (!repo) throw new Error(`Not a GitHub repository: ${spec} (use owner/name or owner/name:read)`);
  return { repo, mode: 'write' };
}

/** Emits bare strings when all repos are write (back-compat), or `{ repo, mode }` objects when any is read-only. */
function serializeRepos(entries) {
  const hasRead = entries.some((e) => e.mode === 'read');
  return hasRead ? entries.map(({ repo, mode }) => ({ repo, mode })) : entries.map(({ repo }) => repo);
}

/** Attaches `repo` to a cloud sandbox (keeping what is attached), then makes its /workspace a clone of it.
 * Says what was done: "/workspace ... is a clone of ... on branch ...", or why it was left as it was. */
export async function connectRepo(id, repoSpec, { ref, commit } = {}) {
  const { repo, mode } = typeof repoSpec === 'string' ? parseRepoSpec(repoSpec) : normalizeRepoEntry(repoSpec);
  const script = connectScript({ repo, sandboxId: id, ref, commit });
  const attached = (await attachedRepos(id)).map(normalizeRepoEntry).filter((e) => e.repo);
  const existing = attached.find((other) => other.repo.toLowerCase() === repo.toLowerCase());
  if (!existing) {
    await setRepos(id, serializeRepos([...attached, { repo, mode }]));
  } else if (existing.mode !== mode) {
    await setRepos(id, serializeRepos(attached.map((e) => (e.repo.toLowerCase() === repo.toLowerCase() ? { repo, mode } : e))));
  }
  const job = await runInSandbox(id, script);
  if (job.exit_code !== 0) throw new Error(String(job.stderr || job.stdout || `the setup command ended ${job.state}`).trim());
  const branch = String(job.stdout ?? '').match(/on branch (\S+)\./)?.[1];
  return branch ? `/workspace in ${id} is a clone of ${repo} on branch ${branch}.`
    : `${repo} is attached to ${id}. ${String(job.stderr ?? '').trim().replace(/^RayTrace: /, '')}`.trim();
}

const pushRule = (id) => `Agents in it push only to ${pushPrefix(id)}<branch>; any other branch, main included, is refused.`;

/** `raytrace sandbox repos [id] [--add owner/name[:read|write] ...] [--remove owner/name ...] [--connect]` */
export async function repos(id, flags = {}) {
  if (flags.local || (id && local.isLocal(id))) throw new Error('GitHub repositories attach to cloud sandboxes only.');
  const add = (flags.add || []).map(parseRepoSpec);
  const remove = (flags.remove || []).map((raw) => {
    const parsed = parseRepoSpec(raw);
    return parsed.repo;
  });
  if (flags.connect && (add.length !== 1 || remove.length)) {
    throw new Error('--connect makes /workspace a clone of one repository: give it exactly one --add owner/name.');
  }
  const targetId = await pickId(id);
  let list;
  if (flags.connect) {
    say(await connectRepo(targetId, add[0], hereFor(add[0].repo)));
    list = await attachedRepos(targetId);
  } else if (add.length || remove.length) {
    const removeSet = new Set(remove.map((r) => r.toLowerCase()));
    const merged = (await attachedRepos(targetId))
      .map(normalizeRepoEntry)
      .filter((entry) => entry.repo && !removeSet.has(entry.repo.toLowerCase()));
    for (const entry of add) {
      const idx = merged.findIndex((existing) => existing.repo.toLowerCase() === entry.repo.toLowerCase());
      if (idx >= 0) merged[idx] = { repo: merged[idx].repo, mode: entry.mode };
      else merged.push(entry);
    }
    list = await setRepos(targetId, serializeRepos(merged));
  } else {
    list = await attachedRepos(targetId);
  }
  if (!list.length) {
    say(`No GitHub repositories attached to ${targetId}. Attach one: raytrace sandbox repos ${targetId} --add owner/name`);
    return;
  }
  say(`GitHub repositories ${targetId} may open:`);
  for (const entry of list) {
    if (typeof entry === 'string') say(`  ${entry}`);
    else if (entry && typeof entry === 'object') say(`  ${entry.repo}${entry.mode === 'read' ? '  (read-only)' : ''}`);
  }
  say(pushRule(targetId));
}

const GIT_INHERIT_MODES = ['none', 'read', 'write'];

async function createFromParent(parentRef, flags = {}) {
  const isLocalBranch = Boolean(flags.local || local.isLocal(parentRef));
  const scopes = parseInheritScopes({ inherit: flags.inherit, empty: Boolean(flags.empty), local: isLocalBranch });
  const model = modelFields(flags, { branch: true });
  const egressPolicy = flags.egress !== undefined && flags.egress !== null ? resolveEgressPolicy({ egressFile: flags.egress }) : null;
  if (isLocalBranch && Object.keys(model).length) {
    throw new UsageError('RayTrace models run in cloud sandboxes only: omit --model, --model-policy and --max-model-spend with --local.');
  }
  if (isLocalBranch) {
    if (flags['inherit-git'] && String(flags['inherit-git']).trim().toLowerCase() !== 'none') {
      throw new UsageError('--inherit-git applies to cloud sandboxes only.');
    }
    if (flags['env-profile']) {
      throw new UsageError('Env profiles require a hosted RayTrace account and apply to cloud sandboxes only; omit --env-profile with --local.');
    }
    if (flags.size) {
      throw new UsageError('--size applies to cloud sandboxes only.');
    }
    await local.preflight(flags, { confirm, interactive });
    return local.branch(parentRef, {
      name: flags.name || null,
      inheritWorkspace: scopes.workspace,
      inheritEnv: scopes.env,
      inheritAuth: scopes.auth,
      parentTurnId: flags['parent-turn'] || null,
      egressPolicy,
    });
  }
  const targetId = checkId(parentRef);
  const requestedSize = validateSize(flags.size);
  const gitMode = String(flags['inherit-git'] ?? 'none').trim().toLowerCase();
  if (!GIT_INHERIT_MODES.includes(gitMode)) {
    throw new UsageError(`Invalid --inherit-git "${flags['inherit-git']}". Choose one of: ${GIT_INHERIT_MODES.join(', ')}.`);
  }
  const body = {
    ...(flags.name ? { name: flags.name } : {}),
    ...(requestedSize ? { size: requestedSize } : {}),
    inherit_workspace: scopes.workspace,
    inherit_env: scopes.env,
    inherit_env_profile: scopes.secrets,
    inherit_auth: scopes.auth,
    inherit_git: gitMode,
    ...(flags['env-profile'] ? { env_profile: flags['env-profile'] } : {}),
    ...(flags['parent-turn'] ? { parent_turn_id: flags['parent-turn'] } : {}),
    ...(egressPolicy ? { egress_policy: egressPolicy.rawYaml } : {}),
    ...model,
  };
  say(`Creating child sandbox from ${targetId}...`);
  let child;
  try {
    child = await call('POST', `/v1/sandboxes/${targetId}/branch`, { body: JSON.stringify(body), headers: JSON_HEADERS });
  } catch (error) {
    throw formatActionError(error);
  }
  say(`\nChild sandbox ${child.id} (${child.name || 'child'}) created from ${targetId}.`);
  const details = [];
  details.push(scopes.workspace ? 'workspace cloned' : 'empty workspace');
  if (child.master_name) details.push(`master: ${child.master_name}${child.master_version ? ` v${child.master_version}` : ''}`);
  else if (child.has_env) details.push('/opt/env cloned');
  if (gitMode !== 'none') details.push(`git: ${gitMode}`);
  if (child.env_profile_name) details.push(`env profile: ${child.env_profile_name}`);
  details.push(scopes.auth ? 'Claude/Codex login copied (allowlisted files only)' : 'fresh /home/node');
  say(`  ${details.join(' · ')}`);
  if (child.parent_turn_id) say(`  parent turn: ${child.parent_turn_id}`);
  if ('model_billing_mode' in child) say(`  ${describeModel(child)}`);
  say(`  Connect: raytrace connect ${child.id}`);
  return child;
}

/** `raytrace sandbox env-profile [id] [<profile-name-or-id> | --detach]` */
export async function envProfile(id, profileRef, flags = {}) {
  if (flags.local || (id && local.isLocal(id))) {
    throw new Error('Env profiles require a hosted RayTrace account and apply to cloud sandboxes only; omit --local.');
  }
  // Allow `raytrace sandbox env-profile <profile-name>` when there is a single cloud sandbox? Keep explicit:
  // If id is not an rtp-... id and no profileRef was given, treat id as sandbox id so pickId/checkId gives a clear error.
  const targetId = await pickId(id);
  if (flags.detach) {
    await call('PUT', `/v1/sandboxes/${targetId}/env-profile`, { headers: JSON_HEADERS, body: JSON.stringify({ env_profile: null }) });
    say(`Detached env profile from ${targetId}. New shells and commands will run without it.`);
    return;
  }
  const wanted = profileRef ?? flags['env-profile'];
  if (wanted) {
    const res = await call('PUT', `/v1/sandboxes/${targetId}/env-profile`, {
      headers: JSON_HEADERS,
      body: JSON.stringify({ env_profile: wanted }),
    });
    const prof = res.env_profile;
    say(`Attached env profile "${prof?.name || wanted}" to ${targetId} (${prof?.key_count ?? 0} vars). New shells and commands will use it.`);
    return;
  }
  const current = await call('GET', `/v1/sandboxes/${targetId}/env-profile`);
  if (!current.env_profile) {
    say(`No env profile attached to ${targetId}. Attach one: raytrace sandbox env-profile ${targetId} <profile-name>`);
    return;
  }
  const prof = current.env_profile;
  say(`Env profile on ${targetId}: ${prof.name} (${prof.id}) · keys: ${(prof.keys || []).join(', ') || '(empty)'}`);
}

export async function create(flags) {
  if (flags.from && flags['from-master']) {
    throw new UsageError('Pick one: --from <parent-id> or --from-master <master>.');
  }
  if (!flags.from && (flags.inherit !== undefined || flags['inherit-git'] !== undefined || flags['parent-turn'] !== undefined)) {
    throw new UsageError('--inherit, --inherit-git, and --parent-turn require --from <parent-id>.');
  }
  if (flags.from) {
    return createFromParent(flags.from, flags);
  }
  const masterRef = flags['from-master'] || null;
  if (flags.repo && !flags.connect) throw new Error('--repo names the GitHub repository to connect to: use it with --connect.');
  if (flags.connect && flags.local) throw new Error('GitHub repositories connect to cloud sandboxes only.');
  if (flags['env-profile'] && flags.local) throw new Error('Env profiles require a hosted RayTrace account and apply to cloud sandboxes only; omit --local.');
  if (masterRef && flags.local) throw new Error('Master sandboxes require a hosted RayTrace account and apply to cloud sandboxes only; omit --local.');
  const model = modelFields(flags);
  if (flags.local && Object.keys(model).length) {
    throw new UsageError('RayTrace models run in cloud sandboxes only: omit --model, --model-policy and --max-model-spend with --local.');
  }
  const root = flags.empty ? null : repoRoot();
  if (!root && !masterRef) throw new Error('Run this from inside a Git repository (or pass --from-master <name> to start with an empty workspace).');
  const egressPolicy = resolveEgressPolicy({ egressFile: flags.egress ?? null, root });
  const name = flags.name || (root ? basename(root) : `${masterRef}-sandbox`);
  // Which GitHub repository to connect to, worked out before anything is uploaded.
  let connecting = null;
  if (flags.connect) {
    const repo = flags.repo ? githubRepo(flags.repo) : (root ? localRepo(root).repo : null);
    if (!repo) {
      throw new Error(flags.repo ? `Not a GitHub repository: ${flags.repo} (use owner/name)`
        : "This repository's origin is not on GitHub. Name the one to connect to: --repo owner/name");
    }
    connecting = { repo, ...(root ? hereFor(repo) : {}) };
  }
  const requestedSize = flags.local ? null : validateSize(flags.size);
  // What the machine lacks is said before the project is read, and Lima fetched if agreed.
  const localName = flags.local ? local.sandboxName(flags, root) : null;
  if (flags.local) await local.preflight(flags, { confirm, interactive });
  const project = root ? listProject(root) : null;
  // The same files, packed the same way, as a cloud sandbox gets: only the copy stays here.
  if (flags.local) return local.create(localName, { root, ...project, archive: await pack(root, project.files), egressPolicy });

  // A local sandbox never uses the beta grant.
  const { plan, beta } = await creditPlan();
  if (plan === 'expired') {
    say('Your free beta sandbox has expired: its 3 days ran out.');
    if (!interactive()) throw new Error('Free beta sandbox expired; no sandbox was created. Ask RayTrace for a new code to try again.');
    if (!(await confirm('Create a regular sandbox instead?', false))) { say('Not created.'); return; }
  } else if (plan === 'use') {
    say(`This is your free beta sandbox${betaEnds(beta) ? `, until ${formatCreditDeadline(betaEnds(beta))}` : ''}.`);
  }
  const useCredit = plan === 'use';
  let archive = null;
  if (project) {
    say(`Packing ${project.files.length} files (${(project.total / 1048576).toFixed(1)} MiB) from ${root}`);
    if (project.skipped.length) say(`Not uploaded (${project.skipped.length}): ${project.skipped.slice(0, 8).join(', ')}${project.skipped.length > 8 ? ', ...' : ''}`);
    archive = await packArchive(root, project.files);
  }
  say(`Creating the ${requestedSize || 'small'} sandbox${masterRef ? ` from master "${masterRef}"` : ''} (the first one on a host takes a little longer)...`);
  const envProfileName = flags['env-profile'] || null;
  let box;
  try {
    box = await upload(archive, name, useCredit, requestedSize, envProfileName, masterRef, model, egressPolicy);
  } catch (error) {
    if (!useCredit || !isCreditRefusal(error)) throw formatActionError(error);
    say(error.status === 410 ? 'Your free beta sandbox expired before it was created.'
      : 'Your free beta sandbox was already created.');
    if (!interactive() || !(await confirm('Create a regular sandbox instead?', false))) {
      throw new Error('Not created as your free beta sandbox; no sandbox was created.');
    }
    try {
      box = await upload(archive, name, false, requestedSize, envProfileName, masterRef, model, egressPolicy);
    } catch (retryError) {
      throw formatActionError(retryError);
    }
  }
  const actualSize = box.size || requestedSize;
  say(`\nSandbox ${box.id}${actualSize ? ` (${actualSize})` : ''} is running.`);
  if (box.master_name) {
    say(`Master environment: ${box.master_name}${box.master_version ? ` v${box.master_version}` : ''} (/opt/env pre-loaded).`);
  }
  if (box.env_profile_name) {
    say(`Env profile attached: ${box.env_profile_name} (injected at command/shell exec time; values scrubbed from traces).`);
  }
  if (egressPolicy?.policy && box.egress_policy) {
    const p = egressPolicy.policy;
    say(`Egress policy: ${p.mode} mode (default: ${p.default}, ${p.rules.length} rule${p.rules.length === 1 ? '' : 's'}) from ${egressPolicy.source}`);
  }
  if (box.credit_applied) {
    say(`Your free beta sandbox${betaEnds(box) ? `, until ${formatCreditDeadline(betaEnds(box))}` : ''}. It shows as Beta in the dashboard.`);
  }
  say(box.transcripts ? 'Claude Code sessions in it are recorded.'
    : `Claude Code transcripts are off: ${box.transcripts_off}. Commands are still recorded.`);
  let notConnected = null;
  if (connecting) {
    say(`Connecting it to GitHub: ${connecting.repo}...`);
    try {
      say(`${await connectRepo(box.id, connecting.repo, connecting)} ${pushRule(box.id)}`);
    } catch (error) {
      notConnected = error;
    }
  }
  if (box.model_billing_mode === 'managed') say(describeModel(box));
  else say('The first time, Claude Code (or Codex) asks you to sign in inside the sandbox: use your own account.');
  say(`Open it:  raytrace connect ${box.id}`);
  if (notConnected) {
    throw new Error(`${box.id} was created, but not connected to GitHub: ${notConnected.message}\n`
      + `Try again: raytrace sandbox repos ${box.id} --add ${connecting.repo} --connect`);
  }
}

export async function list(flags = {}) {
  if (flags.local) return local.list();
  const boxes = await liveSandboxes();
  if (!boxes.length) { say('No sandboxes. Create one from a Git repository: raytrace sandbox create'); return; }
  for (const box of boxes) {
    // The sandbox's creation time (seconds), or its container's once that is known.
    const created = typeof box.created === 'number' ? box.created * 1000 : Date.parse(box.created);
    const age = Math.round((Date.now() - created) / 60000);
    const status = box.restoring ? 'restoring' : String(box.status);
    const size = box.size ? `  ${String(box.size).padEnd(6)}` : '';
    const masterTag = box.master_name ? `  master:${box.master_name}${box.master_version ? `@v${box.master_version}` : ''}` : '';
    const envTag = box.env_profile_name ? `  env:${box.env_profile_name}` : '';
    const parentTag = box.parent_sandbox_id ? `  from:${box.parent_sandbox_name || box.parent_sandbox_id.slice(0, 12)}` : '';
    const modelTag = box.model_billing_mode === 'managed' && box.default_model ? `  model:${box.default_model}` : '';
    const beta = box.beta ? `  Beta${betaEnds(box) ? ` (until ${formatCreditDeadline(betaEnds(box))})` : ''}` : '';
    say(`${box.id}  ${status.padEnd(9)}${size}  ${box.name}${parentTag}${modelTag}${masterTag}${envTag}${beta}  (${age < 120 ? `${age} min` : `${Math.round(age / 60)} h`} old)`);
  }
}

async function waitForRestore(sandboxId) {
  const pollMs = Math.max(10, Number(process.env.RAYTRACE_RESTORE_POLL_MS) || 2000);
  const deadline = Date.now() + 10 * 60_000;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, pollMs));
    const boxes = await call('GET', '/v1/sandboxes');
    const found = Array.isArray(boxes) ? boxes.find((b) => b.id === sandboxId) : null;
    if (!found) throw new Error(`Sandbox ${sandboxId} disappeared while restoring.`);
    if (found.restore_error) throw new Error(`Restore failed: ${found.restore_error}`);
    if (found.status === 'running' && !found.restoring) return found;
  }
  throw new Error(`Timed out waiting for ${sandboxId} to finish restoring. Check status with: raytrace sandbox list`);
}

export async function start(id, flags = {}) {
  if (flags.local || local.isLocal(id)) return local.start(id);
  const requestedSize = validateSize(flags.size);
  const targetId = await pickId(id);
  const opts = requestedSize
    ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ size: requestedSize }) }
    : {};
  let box;
  try {
    box = await call('POST', `/v1/sandboxes/${targetId}/start`, opts);
  } catch (error) {
    throw formatActionError(error);
  }
  if (box.restoring || box.status === 'starting') {
    say(`${targetId} is restoring from archive in the background...`);
    box = await waitForRestore(targetId);
  }
  const actualSize = box.size || requestedSize;
  say(`${box.id || targetId}${actualSize ? ` (${actualSize})` : ''} running`);
  if (box.restore_warning) say(`Note: ${box.restore_warning}`);
  else if (box.restored_from_archive) say('Note: Restored from archive — sign in to Claude Code or Codex again inside the sandbox.');
}
export async function stop(id, flags = {}) {
  if (flags.local || local.isLocal(id)) return local.stop(id);
  const box = await call('POST', `/v1/sandboxes/${await pickId(id)}/stop`); say(`${box.id} stopped; its files are kept`);
}
export async function keepAlive(id, flags = {}) {
  if (flags.local || local.isLocal(id)) {
    throw new Error('Keep-alive applies to cloud sandboxes only (local sandboxes do not auto-stop).');
  }
  const targetId = await pickId(id);
  try {
    await call('POST', `/v1/sandboxes/${targetId}/keep-alive`);
  } catch (error) {
    throw formatActionError(error);
  }
  say(`${targetId} kept alive: idle auto-stop paused for 60 minutes.`);
}

export async function files(id, flags = {}) {
  if (id && !flags.local && !local.isLocal(id)) {
    throw new Error('File lists are set here for local sandboxes only. For a cloud sandbox, use Initial scan in the dashboard.');
  }
  return local.files(id, flags);
}

export async function destroy(id, flags) {
  if (flags.local || local.isLocal(id)) return local.destroy(id, flags, { ask, interactive });
  id = await pickId(id);
  const me = await call('GET', '/v1/me').catch(() => ({}));
  const plan = me.plan ?? {};
  const paid = plan.plan && plan.plan !== 'beta';
  let keep = Boolean(flags['keep-traces']);
  if (!flags.yes) {
    if (!interactive()) throw new Error('Pass --yes to destroy without a prompt (with --yes, traces are deleted unless --keep-traces is passed).');
    say(`This deletes ${id}: its files, and any sign-in made inside it.`);
    if (!paid) say('Free does not keep traces after destroy: its recorded traces are deleted too.\nTo keep them, upgrade to Pro first: https://raytracer.si/pricing');
    if ((await ask('Type the sandbox id to confirm: ')) !== id) { say('Not destroyed.'); return; }
    if (paid && !keep) {
      keep = /^y(es)?$/i.test((await ask('Keep its traces until your retention date? They stay readable and count against your evidences storage. [y/N] ')).trim());
    }
  }
  const result = await call('DELETE', `/v1/sandboxes/${id}${keep ? '?keep_traces=1' : ''}`);
  say(`${id} destroyed.`);
  if (result.traces_kept) say(`Its traces are kept until ${new Date(result.traces_kept_until * 1000).toLocaleDateString()}.`);
  else if (result.traces_deleted === false) say('Note: its traces could not be deleted; they may still show on the dashboard.');
}

/** Exported for tests: the warning shown when connecting to a free beta
 * sandbox whose 3 days are up, or null. The backend stops it; its files stay. */
export function betaExpiryWarning(beta, id, now = Date.now()) {
  if (!beta || beta.credited_sandbox_id !== id) return null;
  const deadline = betaEnds(beta) ? Date.parse(betaEnds(beta)) : NaN;
  if (!beta.expired && !(deadline <= now)) return null;
  return `Warning: your free beta sandbox expired${betaEnds(beta) ? ` (${formatCreditDeadline(betaEnds(beta), now)})` : ''}; `
    + 'RayTrace stops it. Its files are kept.';
}

/** An interactive terminal in the sandbox, carried over one upgraded HTTP request.
 * `raytrace connect <id>` and `raytrace sandbox shell [id]` are the same thing. */
export async function shell(id, flags = {}) {
  if (!interactive()) throw new Error('Connecting to a sandbox needs a terminal.');
  // With no id and no cloud sign-in, the one local sandbox is the likely one.
  if (flags.local || local.isLocal(id) || (!id && Object.keys(local.registry()).length && !account())) return local.shell(id, { agent: flags.agent });
  id = await pickId(id);
  try {
    const warning = betaExpiryWarning(await betaStatus(), id);
    if (warning) say(warning);
  } catch { /* no beta answer: connecting must not depend on it */ }
  const { url, key } = await api();
  const { stdin, stdout } = process;
  const path = `/v1/sandboxes/${id}/shell?rows=${stdout.rows || 24}&cols=${stdout.columns || 80}`;
  await new Promise((resolve, reject) => {
    const target = new URL(path, url);
    const request = target.protocol === 'https:' ? httpsRequest : httpRequest;
    const req = request(target, { headers: { authorization: `Bearer ${key}`, connection: 'Upgrade', upgrade: 'raytrace-shell' } });
    req.on('response', (response) => {
      let text = '';
      response.on('data', (chunk) => { text += chunk; });
      response.on('end', () => {
        // The API does not say whether another account has this sandbox; the likely mix-up is worth naming.
        if (response.statusCode === 404 && account()) {
          return reject(new Error(`No sandbox ${id} in ${account()}'s workspace. If it was made under another account `
            + '(for example in the dashboard), sign in as that one: raytrace auth login'));
        }
        try { reject(new Error(JSON.parse(text).error)); } catch { reject(new Error(`HTTP ${response.statusCode}`)); }
      });
    });
    req.on('upgrade', (_response, socket, head) => {
      const agent = AGENTS[flags.agent];
      say(agent ? `Connected to ${id}, starting ${agent.name} without approval prompts (the sandbox is what contains it); when it exits you are in the sandbox's shell. The sandbox keeps running.\n`
        : `Connected to ${id}. Run \`claude\` (or codex) here; exit to leave. The sandbox keeps running.\n`);
      if (head.length) stdout.write(head);
      // The API's shell takes no command: the agent is started by typing it, which the terminal holds until the shell reads it.
      if (agent) socket.write(`${agent.command}\r`);
      stdin.setRawMode(true);
      stdin.resume();
      stdin.pipe(socket);
      socket.pipe(stdout);
      const done = () => { stdin.unpipe(socket); stdin.setRawMode(false); stdin.pause(); resolve(); };
      socket.on('close', done);
      socket.on('error', done);
    });
    req.on('error', () => reject(unreachable(url)));
    req.end();
  });
  say(`\nLeft ${id}. It is still running. Back in: raytrace connect ${id}   Stop it: raytrace sandbox stop ${id}`);
}
