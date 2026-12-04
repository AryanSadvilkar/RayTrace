/**
 * This machine's local sandboxes, for the proxy: what raytace's sandbox
 * manager answers there, from the CLI's own records instead. Each sandbox is
 * one the CLI made (`raytrace sandbox create --local`, kept in
 * ~/.raytrace/sandboxes.json); its container and state come from the Lima VM
 * (worker/sandbox/projects.py list), and what the kernel saw it do from the
 * fact engine's records there (projects.py activity).
 *
 * limactl is the one the CLI resolved (src/lima.mjs): the user's own, or the
 * one RayTrace downloaded.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findLima } from '../src/lima.mjs';
import { decodeWsl, findWslDistro, findWslDistroState, wslCommand } from '../src/windows-wsl.mjs';

export const VM = process.env.RAYTRACE_VM || 'raytrace';
const SANDBOX = /^rtp-[a-f0-9]{32}$/;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const HOOK = fileURLToPath(new URL('../worker/sandbox/claude-hook.mjs', import.meta.url));
// Listing goes through the VM, a few hundred milliseconds: the forwarder and
// the dashboard both poll it, so one answer serves for a few seconds.
const LIST_TTL_MS = 4000;

export const limactl = () => process.env.RAYTRACE_LIMACTL || findLima()?.binary || 'limactl';

function runProcess(binary, args, { input, wsl = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: wsl });
    const out = []; const err = [];
    child.stdout.on('data', (chunk) => out.push(chunk));
    child.stderr.on('data', (chunk) => err.push(chunk));
    child.on('error', reject);
    child.on('close', (code) => {
      const stdout = wsl ? decodeWsl(Buffer.concat(out)) : Buffer.concat(out).toString('utf8');
      const stderr = wsl ? decodeWsl(Buffer.concat(err)) : Buffer.concat(err).toString('utf8');
      if (code === 0) resolve(stdout);
      else reject(new Error(stderr.trim().split('\n').at(-1) || `${binary} exited ${code}`));
    });
    child.stdin.end(input ?? '');
  });
}

function wslDistro() {
  return !process.env.RAYTRACE_LIMACTL && process.platform === 'win32' ? findWslDistro() : null;
}

const projects = (args, options) => {
  const distro = wslDistro();
  if (distro) {
    return runProcess('wsl.exe', wslCommand(distro, ['python3', '/opt/raytace/projects.py', ...args]), { ...options, wsl: true });
  }
  return runProcess(limactl(), ['shell', '--workdir', '/', VM, 'sudo', 'python3', '/opt/raytace/projects.py', ...args], options);
};

async function vmRunning() {
  const distro = wslDistro();
  if (distro) {
    if (findWslDistroState(distro) !== 'Running') return false;
    try {
      await runProcess('wsl.exe', wslCommand(distro, ['test', '-f', '/etc/raytace/cli-setup']), { wsl: true });
      return true;
    } catch {
      return false;
    }
  }
  const listed = await runProcess(limactl(), ['list', '--format', '{{.Name}} {{.Status}}']);
  return listed.split('\n').some((line) => line === `${VM} Running`);
}

export function localSandboxes({ dataDir }) {
  const registryFile = join(dataDir, 'sandboxes.json');
  const registry = async () => { try { return JSON.parse(await readFile(registryFile, 'utf8')); } catch { return {}; } };
  let cached = null;

  /** Every local sandbox: {id, name, status, created, container_id}, and its
   * Playground forks (with fork_of). Throws
   * while the VM is stopped or unreachable, which says nothing about whether
   * the sandboxes exist (the forwarder must not take them for removed). */
  async function list() {
    if (cached && Date.now() - cached.at < LIST_TTL_MS) return cached.value;
    const boxes = await registry();
    if (!Object.keys(boxes).length) return [];
    if (!(await vmRunning())) throw new Error(`the ${VM} VM is not running`);
    const containers = new Map(JSON.parse((await projects(['list'])) || '[]').map((box) => [box.id, box]));
    const value = Object.entries(boxes).map(([id, box]) => {
      const container = containers.get(id);
      const parentId = box.parent_sandbox_id ?? container?.parent ?? null;
      return { id, name: box.name, root: box.root ?? null, created: box.created, status: container?.status ?? 'missing',
        container_id: container?.container_id ?? null, size_bytes: container?.size_bytes ?? null,
        has_env: Boolean(container?.has_env ?? box.has_env),
        parent_sandbox_id: parentId,
        parent_sandbox_name: box.parent_sandbox_name ?? (parentId ? boxes[parentId]?.name ?? null : null),
        parent_turn_id: box.parent_turn_id ?? null,
        branched_at: box.branched_at ?? null };
    });
    // Playground forks of these sandboxes: their own containers, which the
    // forwarder tails like any sandbox. Not sandboxes of the user's: `fork_of` says so.
    for (const box of containers.values()) {
      if (/^rtf-[a-f0-9]{32}$/.test(box.id) && boxes[box.fork_of]) {
        value.push({ id: box.id, name: null, fork_of: box.fork_of, created: box.created, status: box.status,
          container_id: box.container_id ?? null, size_bytes: box.size_bytes ?? null });
      }
    }
    cached = { at: Date.now(), value };
    return value;
  }

  /** The registry alone, for a listing that must answer with the VM stopped. */
  async function known() {
    const boxes = await registry();
    return Object.entries(boxes).map(([id, box]) => {
      const parentId = box.parent_sandbox_id ?? null;
      return { id, name: box.name, root: box.root ?? null, created: box.created,
        has_env: Boolean(box.has_env),
        parent_sandbox_id: parentId,
        parent_sandbox_name: box.parent_sandbox_name ?? (parentId ? boxes[parentId]?.name ?? null : null),
        parent_turn_id: box.parent_turn_id ?? null,
        branched_at: box.branched_at ?? null };
    });
  }

  /** Creates a local child sandbox branched from `parentId` via Lima `projects.py branch`. */
  async function branch(parentId, options = {}) {
    if (!SANDBOX.test(parentId)) {
      const error = new Error('Invalid parent sandbox id.');
      error.status = 400;
      throw error;
    }
    const boxes = await registry();
    const parent = boxes[parentId];
    if (!parent) {
      const error = new Error('No such local sandbox.');
      error.status = 404;
      throw error;
    }
    const existingNames = new Set(Object.values(boxes).map((b) => b.name));
    let childName = typeof options.name === 'string' && options.name.trim() ? options.name.trim() : '';
    if (childName) {
      if (!NAME.test(childName)) {
        const error = new Error(`"${childName}" cannot be a sandbox name: use letters, digits, dot, dash and underscore (up to 64), starting with a letter or digit.`);
        error.status = 400;
        throw error;
      }
      if (existingNames.has(childName)) {
        const error = new Error(`There is already a local sandbox named ${childName}.`);
        error.status = 409;
        throw error;
      }
    } else {
      const base = `${String(parent.name || 'sandbox').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[^A-Za-z0-9]+/, '').slice(0, 52)}-branch`;
      childName = base;
      for (let n = 2; existingNames.has(childName) && n < 1000; n += 1) childName = `${base.slice(0, 58)}-${n}`;
    }
    if (!(await vmRunning())) {
      const error = new Error(`the ${VM} VM is not running`);
      error.status = 503;
      throw error;
    }
    const inheritWorkspace = options.inherit_workspace !== false;
    const inheritEnv = options.inherit_env !== false;
    const inheritAuth = options.inherit_auth === true;
    const parentTurnId = typeof options.parent_turn_id === 'string' && options.parent_turn_id.trim()
      ? options.parent_turn_id.trim().slice(0, 80) : null;
    const childId = `rtp-${randomBytes(16).toString('hex')}`;
    const token = randomBytes(32).toString('base64url');
    const raw = await projects(['branch', childId], {
      input: JSON.stringify({
        parent: parentId,
        workspace_mode: inheritWorkspace ? 'live' : 'empty',
        inherit_env: inheritEnv,
        auth_mode: inheritAuth ? 'owner_session' : 'fresh',
        copy_sandbox_token: false,
        start: false,
      }),
    });
    const info = JSON.parse(raw.trim().split('\n').at(-1) || '{}');
    const created = new Date().toISOString();
    const record = {
      name: childName,
      root: inheritWorkspace ? (parent.root ?? null) : null,
      token,
      created,
      parent_sandbox_id: parentId,
      parent_sandbox_name: parent.name,
      parent_turn_id: parentTurnId,
      branched_at: created,
      has_env: Boolean(info.has_env),
    };
    const latest = await registry();
    latest[childId] = record;
    await mkdir(dirname(registryFile), { recursive: true });
    await writeFile(registryFile, `${JSON.stringify(latest, null, 2)}\n`, { mode: 0o600 });
    await projects(['start', childId]);
    await projects(['enable-claude', childId], { input: await readFile(HOOK) });
    await projects(['set-token', childId], { input: token });
    cached = null;
    const { token: _omit, ...publicRecord } = record;
    return { id: childId, ...publicRecord, status: 'running', container_id: info.container_id ?? null, size_bytes: null };
  }

  /** What the kernel saw a sandbox do, by kind (files, network, lookups, ...);
   * since/until are epoch ms, to scope it to one prompt. */
  async function activity(id, { since = 0, until = 0 } = {}) {
    if (!SANDBOX.test(id)) throw new Error('Invalid sandbox id');
    const window = [...(since ? ['--since', String(since)] : []), ...(until ? ['--until', String(until)] : [])];
    return JSON.parse(await projects(['activity', id, ...window]));
  }

  /** When a sandbox was created, for its session's start (the CLI's record). */
  async function createdAt(id) { return (await registry())[id]?.created ?? null; }

  return { list, known, branch, activity, createdAt, invalidate: () => { cached = null; } };
}
