import test from 'node:test';
import assert from 'node:assert/strict';
import { checkFileClaims, fileEditClaims } from './file-claims.mjs';

test('detects explicit completed claims and avoids negated, proposed and unsafe paths', () => {
  assert.deepEqual(fileEditClaims('I updated `src/app.js`. Changed `README.md`.'), ['src/app.js', 'README.md']);
  for (const text of ['I did not update `src/app.js`.', 'I will update `src/app.js`.', 'I have not updated `src/app.js`.', 'Updated `../outside.js`.', 'Updated `/etc/hosts`.']) {
    assert.deepEqual(fileEditClaims(text), [], text);
  }
});

test('reports only unmatched paths when snapshots exist', () => {
  const text = 'Updated `src/a.js`. Updated `src/b.js`.';
  assert.deepEqual(checkFileClaims(text, []), []);
  assert.deepEqual(checkFileClaims(text, [{ changes: [{ path: './src/a.js' }] }]), [{ path: 'src/b.js', observedSnapshots: 1 }]);
  assert.deepEqual(checkFileClaims(text, [{ changes: [{ path: 'src/a.js' }, { path: 'src/b.js' }] }]), []);
});

test('ignores questions, conditional statements and code samples', () => {
  for (const text of [
    'Updated `src/app.js`?',
    'Updated `src/app.js` if the tests pass.',
    'Updated `src/app.js` when requested.',
    '```text\nUpdated `src/app.js`.\n```',
    '~~~~text\nUpdated `src/app.js`.\n~~~~~',
    '```text\nUpdated `src/app.js`.',
  ]) assert.deepEqual(fileEditClaims(text), [], text);
  assert.deepEqual(fileEditClaims('```text\nUpdated `sample.js`.\n```\nUpdated `real.js`.'), ['real.js']);
});
