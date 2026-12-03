import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// The egress policy engine runs in the VM under Python; its tests are Python too (test_egress_policy.py).
const script = fileURLToPath(new URL('./test_egress_policy.py', import.meta.url));
const python = spawnSync('python3', ['--version']);

test('sandbox egress policy unit tests pass', { skip: python.error ? 'python3 not installed' : false }, () => {
  const run = spawnSync('python3', ['-B', script], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
});
