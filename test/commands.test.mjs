import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function setupEnv(t) {
  const home = mkdtempSync(join(tmpdir(), 'raytrace-commands-test-'));
  const prevHome = process.env.RAYTRACE_HOME;
  process.env.RAYTRACE_HOME = home;
  t.after(() => {
    if (prevHome === undefined) delete process.env.RAYTRACE_HOME;
    else process.env.RAYTRACE_HOME = prevHome;
    rmSync(home, { recursive: true, force: true });
  });
  return home;
}

test('keyCommand local saves URL, model, and optional API key without touching RAYTACE_PROVIDER', async (t) => {
  setupEnv(t);
  const { readConfig, writeConfig } = await import('../src/config.mjs');
  const { keyCommand } = await import('../src/commands.mjs');

  // Use a high unused port so healthy() never probes a running proxy on 8797.
  writeConfig({ RAYTACE_PORT: '59999' });

  await keyCommand('local', { url: 'http://127.0.0.1:11434/v1/', model: 'qwen2.5:7b', 'api-key': 'local-token' });
  const saved = readConfig();
  assert.equal(saved.RAYTACE_LOCAL_URL, 'http://127.0.0.1:11434/v1');
  assert.equal(saved.RAYTACE_LOCAL_MODEL, 'qwen2.5:7b');
  assert.equal(saved.RAYTACE_LOCAL_API_KEY, 'local-token');
  assert.equal(saved.RAYTACE_PROVIDER, undefined);

  const lines = [];
  const origLog = console.log;
  console.log = (line = '') => lines.push(line);
  try {
    await keyCommand();
  } finally {
    console.log = origLog;
  }
  assert.ok(lines.some((line) => line.includes('local') && line.includes('qwen2.5:7b @ http://127.0.0.1:11434/v1')));

  await keyCommand('local', { remove: true });
  const afterRemove = readConfig();
  assert.equal(afterRemove.RAYTACE_LOCAL_URL, undefined);
  assert.equal(afterRemove.RAYTACE_LOCAL_MODEL, undefined);
  assert.equal(afterRemove.RAYTACE_LOCAL_API_KEY, undefined);
});

test('keyCommand local validates URL and model', async (t) => {
  setupEnv(t);
  const { writeConfig } = await import('../src/config.mjs');
  const { keyCommand } = await import('../src/commands.mjs');
  writeConfig({ RAYTACE_PORT: '59999' });

  await assert.rejects(() => keyCommand('local', { model: 'qwen2.5:7b' }), /URL is required/);
  await assert.rejects(() => keyCommand('local', { url: 'ftp://127.0.0.1/v1', model: 'qwen2.5:7b' }), /http:\/\/ or https:\/\//);
  await assert.rejects(() => keyCommand('local', { url: 'http://127.0.0.1:11434/v1' }), /model name is required/);
});
