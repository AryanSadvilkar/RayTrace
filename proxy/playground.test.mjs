import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import test from 'node:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claudeCodeSpanId } from './claude-code-adapter.mjs';
import { startPlayground, vmAction } from './playground.mjs';

const SANDBOX_ID = `rtp-${'a'.repeat(32)}`;
const SESSION_ID = 'sess-playground-test';
const REQUEST_ID = 'req_test_cut';
const EXCHANGE_ID = claudeCodeSpanId(SESSION_ID, REQUEST_ID);

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function abortErr(signal) {
  const reason = signal?.reason;
  if (reason instanceof Error && reason.name === 'AbortError') return reason;
  const err = new Error('The operation was aborted.');
  err.name = 'AbortError';
  return err;
}

async function setupPlayground(t, handler, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'raytrace-playground-test-'));
  const sandboxDir = join(dir, SANDBOX_ID);
  await mkdir(sandboxDir, { recursive: true });
  const ts = '2026-01-01T00:00:01.000Z';
  const transcript = [
    JSON.stringify({ type: 'user', sessionId: SESSION_ID, timestamp: ts, message: { role: 'user', content: 'Fix bug' } }),
    JSON.stringify({
      type: 'assistant',
      sessionId: SESSION_ID,
      requestId: REQUEST_ID,
      timestamp: '2026-01-01T00:00:02.000Z',
      message: { id: 'msg_1', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'On it' }] },
    }),
  ].join('\n');
  await writeFile(join(sandboxDir, `${SESSION_ID}.jsonl`), `${transcript}\n`);

  const records = options.records ?? [];
  const saves = [];
  const calls = [];
  const db = {
    loadExperiments: () => records,
    saveExperiment: (record) => saves.push(structuredClone(record)),
    snapshotsForAgentSession: async () => [
      { commit: 'commit-start-0001', taken_on: 'prompt', taken_at_ms: Date.parse(ts) },
      { commit: 'commit-final-9999', taken_on: 'stop', taken_at_ms: Date.parse(ts) + 5000 },
    ],
  };

  const runAction = async (action, id, input, actionOpts = {}) => {
    const entry = { action, id, input, options: actionOpts };
    calls.push(entry);
    if (actionOpts.signal?.aborted) throw abortErr(actionOpts.signal);
    return handler(entry);
  };

  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const playground = startPlayground({
    db,
    transcriptsDir: dir,
    hookSource: () => '',
    log() {},
    orphans: false,
    runAction,
    ...options.playgroundOpts,
  });

  return { playground, calls, saves };
}

test('vmAction rejects immediately on an already-aborted signal without spawning and cleans up listeners', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'raytrace-vmaction-test-'));
  const prevLima = process.env.RAYTRACE_LIMACTL;
  t.after(async () => {
    if (prevLima === undefined) delete process.env.RAYTRACE_LIMACTL;
    else process.env.RAYTRACE_LIMACTL = prevLima;
    await rm(dir, { recursive: true, force: true });
  });

  // Nonexistent binary ensures spawn would fail with ENOENT if called.
  process.env.RAYTRACE_LIMACTL = join(dir, 'does-not-exist-limactl');
  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(
    vmAction('list', null, null, { signal: preAborted.signal }),
    (err) => err?.name === 'AbortError',
  );
  assert.equal(getEventListeners(preAborted.signal, 'abort').length, 0);

  // Error path (ENOENT) cleans up the abort listener.
  const errController = new AbortController();
  await assert.rejects(vmAction('list', null, null, { signal: errController.signal }));
  assert.equal(getEventListeners(errController.signal, 'abort').length, 0);

  // Close path (real spawned process exiting) cleans up the abort listener.
  process.env.RAYTRACE_LIMACTL = process.execPath;
  const closeController = new AbortController();
  const res = await vmAction('list', null, null, { signal: closeController.signal });
  assert.notEqual(res.code, 0);
  assert.equal(getEventListeners(closeController.signal, 'abort').length, 0);
});

test('remove(id) during creating (branch) cancels cleanly, skips exec, awaits settlement, and cleans up container', async (t) => {
  const branchStarted = deferred();
  const branchRelease = deferred();
  const timeline = [];

  const { playground, calls } = await setupPlayground(t, async ({ action, options }) => {
    timeline.push(`start:${action}`);
    if (action === 'branch') {
      branchStarted.resolve();
      await new Promise((resolve) => {
        options.signal.addEventListener('abort', () => {
          timeline.push('branch:aborted');
          resolve();
        }, { once: true });
        branchRelease.promise.then(resolve);
      });
      timeline.push('end:branch');
      return { code: 1, stdout: '', stderr: 'terminated' };
    }
    timeline.push(`end:${action}`);
    return { code: 0, stdout: '{}', stderr: '' };
  });

  const fork = await playground.create({ exchange_id: EXCHANGE_ID, check: 'npm test' });
  assert.equal(fork.status, 'creating');
  await branchStarted.promise;

  // Before remove(id) settles, stop/delete must not have run yet.
  const removing = playground.remove(fork.id);
  await removing;

  assert.equal(calls.some((c) => c.action === 'exec'), false);
  const stopIdx = timeline.indexOf('start:stop');
  const deleteIdx = timeline.indexOf('start:delete');
  const branchEndIdx = timeline.indexOf('end:branch');
  assert.ok(branchEndIdx !== -1 && stopIdx > branchEndIdx, `expected stop after branch settled: ${timeline.join(', ')}`);
  assert.ok(deleteIdx > stopIdx, `expected delete after stop: ${timeline.join(', ')}`);

  const updated = playground.get(fork.id);
  assert.equal(updated.status, 'cancelled');
  assert.equal(updated.error, null);
  assert.equal(updated.check.status, 'skipped');
  assert.ok(updated.deleted_at);

  // Cleanly unlocked: can create another fork immediately after await remove(id).
  branchRelease.resolve();
  const second = await playground.create({ exchange_id: EXCHANGE_ID });
  assert.ok(second.id);
  await playground.remove(second.id);
});

test('remove(id) while waiting in exclusive() cancels cleanly without starting branch or exec', async (t) => {
  const gate = deferred();
  const enteredExclusive = deferred();

  const { playground, calls } = await setupPlayground(
    t,
    async ({ action }) => ({ code: 0, stdout: '{}', stderr: '' }),
    {
      playgroundOpts: {
        exclusive: async (fn) => {
          enteredExclusive.resolve();
          await gate.promise;
          return fn();
        },
      },
    },
  );

  const fork = await playground.create({ exchange_id: EXCHANGE_ID, check: 'npm test' });
  await enteredExclusive.promise;

  let removeSettled = false;
  const removing = playground.remove(fork.id).then((res) => {
    removeSettled = true;
    return res;
  });

  // remove() must wait for exclusive(start) to settle before running stop/delete.
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(removeSettled, false);
  assert.equal(calls.length, 0);

  gate.resolve();
  await removing;

  assert.equal(calls.some((c) => c.action === 'branch' || c.action === 'exec'), false);
  assert.deepEqual(calls.map((c) => c.action), ['stop', 'delete']);
  assert.equal(fork.status, 'cancelled');
  assert.equal(fork.error, null);
  assert.equal(fork.check.status, 'skipped');
  assert.ok(fork.deleted_at);

  const nextFork = await playground.create({ exchange_id: EXCHANGE_ID });
  assert.ok(nextFork.id);
  await playground.remove(nextFork.id);
});

test('remove(id) during running (exec) aborts exec, skips collecting/check, and unlocks create()', async (t) => {
  const execStarted = deferred();
  const timeline = [];

  const { playground, calls } = await setupPlayground(t, async ({ action, options }) => {
    timeline.push(`start:${action}`);
    if (action === 'branch') return { code: 0, stdout: '{}', stderr: '' };
    if (action === 'exec') {
      execStarted.resolve();
      await new Promise((resolve) => options.signal.addEventListener('abort', resolve, { once: true }));
      timeline.push('end:exec');
      return { code: null, stdout: '', stderr: '' };
    }
    return { code: 0, stdout: '{}', stderr: '' };
  });

  const fork = await playground.create({ exchange_id: EXCHANGE_ID, check: 'npm test' });
  await execStarted.promise;
  assert.equal(playground.get(fork.id).status, 'running');

  await playground.remove(fork.id);

  assert.equal(calls.some((c) => c.action === 'collect-snapshots'), false);
  assert.equal(calls.filter((c) => c.action === 'exec').length, 1);
  assert.ok(timeline.indexOf('start:stop') > timeline.indexOf('end:exec'));
  assert.deepEqual(calls.map((c) => c.action), ['branch', 'exec', 'stop', 'delete']);

  const updated = playground.get(fork.id);
  assert.equal(updated.status, 'cancelled');
  assert.equal(updated.error, null);
  assert.equal(updated.check.status, 'skipped');
  assert.ok(updated.deleted_at);

  const nextFork = await playground.create({ exchange_id: EXCHANGE_ID });
  assert.ok(nextFork.id);
  await playground.remove(nextFork.id);
});

test('remove(id) during post-exec settle sleep interrupts sleep immediately, skips collect-snapshots and check, and unlocks create()', async (t) => {
  const { playground, calls, saves } = await setupPlayground(t, async ({ action }) => {
    if (action === 'branch') return { code: 0, stdout: '{}', stderr: '' };
    if (action === 'exec') return { code: 0, stdout: '', stderr: '' };
    return { code: 0, stdout: '{}', stderr: '' };
  });

  const fork = await playground.create({ exchange_id: EXCHANGE_ID, check: 'npm test' });

  // Wait until exec finishes and run() enters the 3-second collecting settle sleep.
  await new Promise((resolve) => {
    const poll = setInterval(() => {
      if (playground.get(fork.id).status === 'collecting') {
        clearInterval(poll);
        resolve();
      }
    }, 5);
  });

  const startedAt = Date.now();
  await playground.remove(fork.id);
  const elapsedMs = Date.now() - startedAt;

  assert.ok(elapsedMs < 1000, `expected remove() to interrupt 3000ms sleep immediately, took ${elapsedMs}ms`);
  assert.equal(calls.some((c) => c.action === 'collect-snapshots'), false);
  // Only the agent exec ran, never the check exec.
  assert.equal(calls.filter((c) => c.action === 'exec').length, 1);
  assert.deepEqual(calls.map((c) => c.action), ['branch', 'exec', 'stop', 'delete']);

  const updated = playground.get(fork.id);
  assert.equal(updated.status, 'cancelled');
  assert.equal(updated.error, null);
  assert.equal(updated.check.status, 'skipped');
  assert.ok(updated.deleted_at);
  assert.equal(saves.at(-1).status, 'cancelled');

  // Immediate create() after await remove(id) must succeed.
  const nextFork = await playground.create({ exchange_id: EXCHANGE_ID });
  assert.ok(nextFork.id);
  await playground.remove(nextFork.id);
});

test('remove(id) on a timed-out job during collecting prevents check(), while non-removed timed-out job collects and checks', async (t) => {
  // Part A: timed-out job removed during collecting skips check()
  const execStartedA = deferred();
  const collectStartedA = deferred();
  const collectDoneA = deferred();

  const { playground: pgA, calls: callsA } = await setupPlayground(
    t,
    async ({ action, options }) => {
      if (action === 'branch') return { code: 0, stdout: '{}', stderr: '' };
      if (action === 'exec') {
        execStartedA.resolve();
        await new Promise((resolve) => options.signal.addEventListener('abort', resolve, { once: true }));
        return { code: null, stdout: '', stderr: '' };
      }
      if (action === 'collect-snapshots') {
        collectStartedA.resolve();
        await new Promise((resolve) => {
          options.signal.addEventListener('abort', resolve, { once: true });
          collectDoneA.promise.then(resolve);
        });
        return { code: 1, stdout: '', stderr: 'aborted' };
      }
      return { code: 0, stdout: '{}', stderr: '' };
    },
    { playgroundOpts: { minMinutes: 0, settleMs: 10 } },
  );

  const forkA = await pgA.create({ exchange_id: EXCHANGE_ID, minutes: 0.0004, check: 'npm test' });
  await execStartedA.promise;
  await collectStartedA.promise;
  assert.equal(forkA.timed_out, true);

  await pgA.remove(forkA.id);
  collectDoneA.resolve();

  assert.equal(callsA.filter((c) => c.action === 'exec').length, 1);
  assert.equal(forkA.status, 'cancelled');
  assert.equal(forkA.error, null);
  assert.equal(forkA.check.status, 'skipped');
  assert.ok(forkA.deleted_at);

  // Part B: timed-out job removed during checking cancels cleanly
  const checkStartedB = deferred();
  const { playground: pgB, calls: callsB } = await setupPlayground(
    t,
    async ({ action, input, options }) => {
      if (action === 'branch') return { code: 0, stdout: '{}', stderr: '' };
      if (action === 'exec' && input?.mode === 'stream') {
        await new Promise((resolve) => options.signal.addEventListener('abort', resolve, { once: true }));
        return { code: null, stdout: '', stderr: '' };
      }
      if (action === 'collect-snapshots') {
        return { code: 0, stdout: JSON.stringify({ final: 'fork-final-1', changes: [] }), stderr: '' };
      }
      if (action === 'exec' && input?.mode === 'capture') {
        checkStartedB.resolve();
        await new Promise((resolve) => options.signal.addEventListener('abort', resolve, { once: true }));
        return { code: null, stdout: '', stderr: 'killed' };
      }
      return { code: 0, stdout: '{}', stderr: '' };
    },
    { playgroundOpts: { minMinutes: 0, settleMs: 10 } },
  );

  const forkB = await pgB.create({ exchange_id: EXCHANGE_ID, minutes: 0.0004, check: 'npm test' });
  await checkStartedB.promise;
  await pgB.remove(forkB.id);

  assert.equal(callsB.filter((c) => c.action === 'exec').length, 2);
  assert.equal(forkB.status, 'cancelled');
  assert.equal(forkB.error, null);
  assert.equal(forkB.check.status, 'skipped');
  assert.ok(forkB.deleted_at);

  // Part C: non-removed timed-out job still collects snapshots and runs check(), and later remove() preserves results
  const finishedC = deferred();
  const { playground: pgC, calls: callsC } = await setupPlayground(
    t,
    async ({ action, input, options }) => {
      if (action === 'branch') return { code: 0, stdout: '{}', stderr: '' };
      if (action === 'exec' && input?.mode === 'stream') {
        await new Promise((resolve) => options.signal.addEventListener('abort', resolve, { once: true }));
        return { code: null, stdout: '', stderr: '' };
      }
      if (action === 'collect-snapshots') {
        return { code: 0, stdout: JSON.stringify({ final: 'fork-final-2', changes: [{ path: 'a.txt' }] }), stderr: '' };
      }
      if (action === 'exec' && input?.mode === 'capture') {
        return { code: 0, stdout: JSON.stringify({ exit_code: 0, output: 'all good', timed_out: false }), stderr: '' };
      }
      if (action === 'stop') finishedC.resolve();
      return { code: 0, stdout: '{}', stderr: '' };
    },
    { playgroundOpts: { minMinutes: 0, settleMs: 10 } },
  );

  const forkC = await pgC.create({ exchange_id: EXCHANGE_ID, minutes: 0.0004, check: 'npm test' });
  await finishedC.promise;
  // Wait a tick for run() finally + activeRuns cleanup to settle.
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(forkC.timed_out, true);
  assert.equal(forkC.status, 'failed');
  assert.match(forkC.error, /^Stopped after /);
  assert.equal(forkC.comparison.fork, 'fork-final-2');
  assert.equal(forkC.check.status, 'passed');
  assert.equal(callsC.filter((c) => c.action === 'collect-snapshots').length, 1);
  assert.equal(callsC.filter((c) => c.action === 'exec' && c.input?.mode === 'capture').length, 1);

  // Deleting an already-failed fork later preserves its status, error, and check results.
  await pgC.remove(forkC.id);
  assert.equal(forkC.status, 'failed');
  assert.match(forkC.error, /^Stopped after /);
  assert.equal(forkC.check.status, 'passed');
  assert.ok(forkC.deleted_at);
});

test('remove(id) on an already-completed fork preserves status, error, and check results', async (t) => {
  const finished = deferred();
  const { playground } = await setupPlayground(
    t,
    async ({ action, input }) => {
      if (action === 'branch') return { code: 0, stdout: '{}', stderr: '' };
      if (action === 'exec' && input?.mode === 'stream') {
        return { code: 0, stdout: '', stderr: '' };
      }
      if (action === 'collect-snapshots') {
        return { code: 0, stdout: JSON.stringify({ final: 'fork-final-ok', changes: [] }), stderr: '' };
      }
      if (action === 'exec' && input?.mode === 'capture') {
        return { code: 0, stdout: JSON.stringify({ exit_code: 0, output: 'ok', timed_out: false }), stderr: '' };
      }
      if (action === 'stop') finished.resolve();
      return { code: 0, stdout: '{}', stderr: '' };
    },
    { playgroundOpts: { settleMs: 10 } },
  );

  const fork = await playground.create({ exchange_id: EXCHANGE_ID, check: 'npm test' });
  await finished.promise;
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(fork.status, 'completed');
  assert.equal(fork.error, null);
  assert.equal(fork.check.status, 'passed');

  await playground.remove(fork.id);
  assert.equal(fork.status, 'completed');
  assert.equal(fork.error, null);
  assert.equal(fork.check.status, 'passed');
  assert.ok(fork.deleted_at);
});
