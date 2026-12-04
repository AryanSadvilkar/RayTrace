import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claudeCodeSpanId } from './claude-code-adapter.mjs';
import { startPlayground, vmAction } from './playground.mjs';

const SANDBOX_ID = `rtp-${'a'.repeat(32)}`;
const SESSION_ID = '11111111-1111-4111-8111-111111111111';
const REQUEST_ID = 'req-step-1';
const COMMIT_A = '1'.repeat(40);
const COMMIT_B = '2'.repeat(40);

const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;

async function waitFor(predicate, label, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await new Promise((resolve) => realSetTimeout(resolve, 15));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function setupHarness(t, { hold = {}, checkCommand = 'npm test', exclusive = null } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'raytrace-pg-cancel-'));
  const sandboxDir = join(dir, 'transcripts', SANDBOX_ID);
  await mkdir(sandboxDir, { recursive: true });
  const t0 = '2026-12-01T10:00:00.000Z';
  const t1 = '2026-12-01T10:00:01.000Z';
  const transcriptLines = [
    JSON.stringify({ type: 'user', sessionId: SESSION_ID, timestamp: t0, message: { role: 'user', content: 'fix the bug' } }),
    JSON.stringify({
      type: 'assistant',
      sessionId: SESSION_ID,
      requestId: REQUEST_ID,
      timestamp: t1,
      message: {
        id: 'msg-1',
        role: 'assistant',
        model: 'claude-sonnet-5',
        content: [{ type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'ls' } }],
      },
    }),
    JSON.stringify({ type: 'user', sessionId: SESSION_ID, timestamp: '2026-12-01T10:00:02.000Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'ok' }] } }),
  ].join('\n') + '\n';
  await writeFile(join(sandboxDir, `${SESSION_ID}.jsonl`), transcriptLines);

  const traceLog = join(dir, 'vm-events.jsonl');
  const boxesFile = join(dir, 'boxes.json');
  await writeFile(boxesFile, JSON.stringify({}));
  await writeFile(join(dir, 'config.json'), JSON.stringify({ hold, commitB: COMMIT_B }));

  await writeFile(join(dir, 'limactl'), `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const dir = ${JSON.stringify(dir)};
const traceLog = ${JSON.stringify(traceLog)};
const boxesFile = ${JSON.stringify(boxesFile)};
const config = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
const args = process.argv.slice(process.argv.indexOf('/opt/raytace/projects.py') + 1);
const action = args[0];
const id = args[1] && !args[1].startsWith('-') ? args[1] : null;
const stdinText = action === 'branch' || action === 'exec' || action === 'collect-snapshots'
  ? fs.readFileSync(0, 'utf8') : '';
const record = (kind, extra = {}) => fs.appendFileSync(traceLog, JSON.stringify({ kind, action, id, at: Date.now(), ...extra }) + '\\n');
const readBoxes = () => JSON.parse(fs.readFileSync(boxesFile, 'utf8'));
const writeBoxes = (boxes) => fs.writeFileSync(boxesFile, JSON.stringify(boxes));

record('start');
if (id) fs.writeFileSync(path.join(dir, 'started-' + action + '-' + id), '1');

function finish() {
  const boxes = readBoxes();
  if (action === 'branch') {
    boxes[id] = { id, status: 'running' };
    writeBoxes(boxes);
    console.log(JSON.stringify({ container_id: 'cid-' + id }));
  } else if (action === 'exec') {
    const req = JSON.parse(stdinText || '{}');
    if (req.mode === 'capture') {
      console.log(JSON.stringify({ exit_code: 0, timed_out: false, output: 'ok' }));
    } else {
      console.log(JSON.stringify({ type: 'result', result: 'done', num_turns: 1, total_cost_usd: 0.01, duration_ms: 10 }));
    }
  } else if (action === 'collect-snapshots') {
    console.log(JSON.stringify({ final: config.commitB, changes: [] }));
  } else if (action === 'stop') {
    if (!boxes[id]) {
      record('stop-missing');
      console.error('No such container: ' + id);
      process.exit(1);
    }
    boxes[id].status = 'exited';
    writeBoxes(boxes);
    console.log(JSON.stringify({}));
  } else if (action === 'delete') {
    if (!boxes[id]) {
      record('delete-missing');
      console.error('No such container: ' + id);
      process.exit(1);
    }
    delete boxes[id];
    writeBoxes(boxes);
    console.log(JSON.stringify({}));
  } else if (action === 'list') {
    console.log(JSON.stringify(Object.values(boxes)));
  }
  record('end', { code: 0 });
  process.exit(0);
}

process.on('SIGTERM', () => {
  record('aborted');
  process.exit(143);
});

const holdAction = action === 'exec' && stdinText && JSON.parse(stdinText).mode === 'capture' ? 'check' : action;
if (config.hold[holdAction]) {
  const timer = setInterval(() => {
    if (!fs.existsSync(dir)) { clearInterval(timer); process.exit(0); }
    if (fs.existsSync(path.join(dir, 'release-' + holdAction + '-' + id))) {
      clearInterval(timer);
      finish();
    }
  }, 15);
} else {
  finish();
}
`, { mode: 0o755 });

  const before = { path: process.env.PATH, lima: process.env.RAYTRACE_LIMACTL, ssh: process.env.RAYTACE_WORKER_SSH };
  process.env.PATH = `${dir}:${before.path}`;
  process.env.RAYTRACE_LIMACTL = join(dir, 'limactl');
  delete process.env.RAYTACE_WORKER_SSH;

  const experiments = new Map();
  const saves = [];
  const playground = startPlayground({
    db: {
      loadExperiments: () => [],
      saveExperiment: (job) => {
        experiments.set(job.id, structuredClone(job));
        saves.push(structuredClone(job));
      },
      snapshotsForAgentSession: async () => [
        { commit: COMMIT_A, parent: null, taken_on: 'prompt', taken_at_ms: Date.parse(t0), changed: true },
      ],
    },
    transcriptsDir: join(dir, 'transcripts'),
    hookSource: () => '// hook',
    exclusive,
    orphans: false,
    log() {},
  });

  t.after(async () => {
    process.env.PATH = before.path;
    if (before.lima === undefined) delete process.env.RAYTRACE_LIMACTL;
    else process.env.RAYTRACE_LIMACTL = before.lima;
    if (before.ssh === undefined) delete process.env.RAYTACE_WORKER_SSH;
    else process.env.RAYTRACE_WORKER_SSH = before.ssh;
    await rm(dir, { recursive: true, force: true });
  });

  const events = () => (existsSync(traceLog)
    ? readFileSync(traceLog, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
    : []);
  const boxes = () => JSON.parse(readFileSync(boxesFile, 'utf8'));
  const exchangeId = claudeCodeSpanId(SESSION_ID, REQUEST_ID);

  return {
    dir,
    playground,
    exchangeId,
    events,
    boxes,
    saves,
    createFork: (extra = {}) => playground.create({ exchange_id: exchangeId, check: checkCommand, ...extra }),
    waitForAction: (action, id) => waitFor(() => existsSync(join(dir, `started-${action}-${id}`)), `${action} ${id}`),
    releaseAction: (action, id) => writeFile(join(dir, `release-${action}-${id}`), '1'),
  };
}

test('vmAction rejects immediately on pre-aborted signal without spawning worker', async (t) => {
  const { dir, events } = await setupHarness(t);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    vmAction('list', null, null, { signal: controller.signal }),
    (err) => err?.name === 'AbortError' || /abort/i.test(err?.message ?? ''),
  );
  assert.equal(existsSync(join(dir, 'vm-events.jsonl')), false);
  assert.deepEqual(events(), []);
});

test('removing a fork while creating aborts branch, leaves no orphan container, and unlocks new forks immediately', async (t) => {
  const h = await setupHarness(t, { hold: { branch: true } });
  const job = await h.createFork();
  await h.waitForAction('branch', job.id);

  const deleted = await h.playground.remove(job.id);
  assert.equal(deleted.status, 'cancelled');
  assert.ok(deleted.deleted_at);
  assert.equal(deleted.error, null);
  assert.equal(deleted.check?.status, 'skipped');
  assert.deepEqual(h.boxes(), {});

  const evs = h.events();
  assert.equal(evs.some((e) => e.action === 'exec'), false);
  assert.equal(evs.some((e) => e.action === 'collect-snapshots'), false);
  assert.equal(evs.some((e) => e.action === 'branch' && e.kind === 'aborted'), true);

  // Creating another fork immediately after remove() must succeed without waiting.
  await assert.doesNotReject(async () => {
    const next = await h.playground.create({ exchange_id: h.exchangeId, message: 'second run' });
    await h.waitForAction('branch', next.id);
    await h.playground.remove(next.id);
  });
});

test('removing a fork while running awaits settlement before delete, skips collect-snapshots, and never overwrites status to failed', async (t) => {
  const h = await setupHarness(t, { hold: { exec: true } });
  const job = await h.createFork();
  await h.waitForAction('exec', job.id);

  const deleted = await h.playground.remove(job.id);
  assert.equal(deleted.status, 'cancelled');
  assert.ok(deleted.deleted_at);
  assert.equal(deleted.error, null);
  assert.equal(deleted.check?.status, 'skipped');
  assert.deepEqual(h.boxes(), {});

  // Wait briefly to verify no background run() continuation overwrites status or calls collect-snapshots.
  await new Promise((resolve) => setTimeout(resolve, 100));
  const stored = h.playground.get(job.id);
  assert.equal(stored.status, 'cancelled');
  assert.equal(stored.error, null);
  assert.ok(stored.deleted_at);

  const evs = h.events();
  assert.equal(evs.some((e) => e.action === 'collect-snapshots'), false);
  const execAbortIdx = evs.findIndex((e) => e.action === 'exec' && e.kind === 'aborted');
  const stopIdx = evs.findIndex((e) => e.action === 'stop' && e.kind === 'start');
  const deleteIdx = evs.findIndex((e) => e.action === 'delete' && e.kind === 'end');
  assert.ok(execAbortIdx >= 0 && stopIdx > execAbortIdx && deleteIdx > stopIdx, `Expected exec abort -> stop -> delete, got ${JSON.stringify(evs)}`);

  // Immediate follow-up creation must not throw "A fork is already running".
  const followUp = await h.createFork({ check: '' });
  await h.waitForAction('exec', followUp.id);
  await h.playground.remove(followUp.id);
});

test('removing a fork during collecting cancels wait immediately and skips check', async (t) => {
  const h = await setupHarness(t);
  const job = await h.createFork();
  await waitFor(() => h.playground.get(job.id)?.status === 'collecting', 'collecting status');

  const startedAt = Date.now();
  const deleted = await h.playground.remove(job.id);
  const elapsedMs = Date.now() - startedAt;

  assert.ok(elapsedMs < 1500, `Expected collecting abort to interrupt 3s wait, took ${elapsedMs}ms`);
  assert.equal(deleted.status, 'cancelled');
  assert.ok(deleted.deleted_at);
  assert.equal(deleted.error, null);
  assert.equal(deleted.check?.status, 'skipped');
  assert.deepEqual(h.boxes(), {});
  assert.equal(h.events().some((e) => e.action === 'collect-snapshots'), false);
});

test('removing a timed-out fork while checking cancels check cleanly instead of running to completion', async (t) => {
  const h = await setupHarness(t, { hold: { exec: true, check: true } });
  const timer = realSetTimeout(() => t.mock.timers.reset(), 5000);
  t.after(() => realClearTimeout(timer));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const job = await h.createFork({ minutes: 1 });
  await h.waitForAction('exec', job.id);
  await waitFor(() => h.playground.get(job.id)?.status === 'running', 'running status', 2000);
  t.mock.timers.tick(60_000);
  await waitFor(() => h.playground.get(job.id)?.status === 'collecting', 'collecting after timeout', 2000);
  t.mock.timers.tick(3000);
  await waitFor(() => h.playground.get(job.id)?.status === 'checking', 'checking status', 2000);
  t.mock.timers.reset();

  const deleted = await h.playground.remove(job.id);
  assert.equal(deleted.status, 'cancelled');
  assert.ok(deleted.deleted_at);
  assert.equal(deleted.error, null);
  assert.equal(deleted.check?.status, 'skipped');
  assert.deepEqual(h.boxes(), {});
});

test('removing an already completed fork keeps completed status and results while setting deleted_at', async (t) => {
  const h = await setupHarness(t, { checkCommand: '' });
  const job = await h.createFork({ check: '' });
  await waitFor(() => h.playground.get(job.id)?.status === 'completed', 'completed status', 6000);

  const deleted = await h.playground.remove(job.id);
  assert.equal(deleted.status, 'completed');
  assert.ok(deleted.deleted_at);
  assert.equal(deleted.comparison?.fork, COMMIT_B);
  assert.deepEqual(h.boxes(), {});
});

test('a timed-out fork without deletion still collects snapshots and completes its check', async (t) => {
  const h = await setupHarness(t, { hold: { exec: true } });
  const timer = realSetTimeout(() => t.mock.timers.reset(), 5000);
  t.after(() => realClearTimeout(timer));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const job = await h.createFork({ minutes: 1 });
  await h.waitForAction('exec', job.id);
  await waitFor(() => h.playground.get(job.id)?.status === 'running', 'running status', 2000);
  t.mock.timers.tick(60_000);
  await waitFor(() => h.playground.get(job.id)?.status === 'collecting', 'collecting status', 2000);
  t.mock.timers.tick(3000);
  await waitFor(() => h.playground.get(job.id)?.status === 'failed', 'failed after timeout check', 2000);
  t.mock.timers.reset();
  await waitFor(() => h.boxes()[job.id]?.status === 'exited', 'fork stopped in finally', 2000);

  const final = h.playground.get(job.id);
  assert.equal(final.timed_out, true);
  assert.equal(final.comparison?.fork, COMMIT_B);
  assert.equal(final.check?.status, 'passed');
  assert.equal(h.boxes()[job.id]?.status, 'exited');
});

test('cancelling a fork blocked on exclusive lock and concurrent remove() calls serialize cleanly', async (t) => {
  let releaseLock;
  const gate = new Promise((resolve) => { releaseLock = resolve; });
  const h = await setupHarness(t, {
    exclusive: async (fn) => { await gate; return fn(); },
  });
  const job = await h.createFork();
  assert.equal(h.playground.get(job.id).status, 'creating');

  const r1 = h.playground.remove(job.id);
  const r2 = h.playground.remove(job.id);
  releaseLock();
  const [d1, d2] = await Promise.all([r1, r2]);
  assert.equal(d1.status, 'cancelled');
  assert.equal(d2.status, 'cancelled');
  assert.ok(d1.deleted_at);
  assert.equal(d1.check?.status, 'skipped');
  const starts = h.events().filter((e) => e.kind === 'start').map((e) => e.action);
  assert.deepEqual(starts, ['stop', 'delete']);
});
