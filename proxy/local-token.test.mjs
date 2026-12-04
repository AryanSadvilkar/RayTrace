import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { dataFolder, ensureToken, readToken } from './local-token.mjs';

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'raytrace-local-token-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function withEnv(t, overrides) {
  const previous = {};
  for (const key of Object.keys(overrides)) {
    previous[key] = process.env[key];
    if (overrides[key] === undefined) delete process.env[key];
    else process.env[key] = overrides[key];
  }
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

test('dataFolder prefers RAYTACE_DATA_DIR, then RAYTRACE_HOME, then homedir/.raytrace', (t) => {
  withEnv(t, { RAYTACE_DATA_DIR: '/custom/data', RAYTRACE_HOME: '/custom/home' });
  assert.equal(dataFolder(), '/custom/data');

  process.env.RAYTACE_DATA_DIR = '';
  assert.equal(dataFolder(), '/custom/home');

  delete process.env.RAYTACE_DATA_DIR;
  delete process.env.RAYTRACE_HOME;
  assert.equal(dataFolder(), join(homedir(), '.raytrace'));
});

test('readToken returns null for missing, unreadable or blank token files and trims valid tokens', (t) => {
  const dir = makeTempDir(t);
  assert.equal(readToken(join(dir, 'missing-folder')), null);
  assert.equal(readToken(dir), null);

  writeFileSync(join(dir, 'api-token'), '');
  assert.equal(readToken(dir), null);

  writeFileSync(join(dir, 'api-token'), '   \n\t  ');
  assert.equal(readToken(dir), null);

  writeFileSync(join(dir, 'api-token'), '  secret-token-123 \n');
  assert.equal(readToken(dir), 'secret-token-123');
});

test('ensureToken creates nested folder, persists a 64-char hex token and reads it back', (t) => {
  const dir = makeTempDir(t);
  const nested = join(dir, 'nested', 'state');

  const token = ensureToken(nested);
  assert.match(token, /^[0-9a-f]{64}$/);
  assert.equal(readToken(nested), token);
  assert.equal(readFileSync(join(nested, 'api-token'), 'utf8'), `${token}\n`);

  if (process.platform !== 'win32') {
    assert.equal(statSync(nested).mode & 0o777, 0o700);
    assert.equal(statSync(join(nested, 'api-token')).mode & 0o777, 0o600);
  }
});

test('ensureToken is idempotent, preserves existing tokens and supports rotation after deletion', (t) => {
  const dir = makeTempDir(t);
  const first = ensureToken(dir);
  const second = ensureToken(dir);
  assert.equal(second, first);

  // Deleting the token file lets ensureToken mint a fresh credential.
  unlinkSync(join(dir, 'api-token'));
  assert.equal(readToken(dir), null);
  const rotated = ensureToken(dir);
  assert.match(rotated, /^[0-9a-f]{64}$/);
  assert.notEqual(rotated, first);

  // Pre-existing custom token is never overwritten.
  const customDir = makeTempDir(t);
  writeFileSync(join(customDir, 'api-token'), 'existing-custom-token\n');
  assert.equal(ensureToken(customDir), 'existing-custom-token');
  assert.equal(readToken(customDir), 'existing-custom-token');
});

test('ensureToken and readToken default to dataFolder() and throw when folder path is a file', (t) => {
  const dir = makeTempDir(t);
  const envFolder = join(dir, 'env-home');
  withEnv(t, { RAYTACE_DATA_DIR: envFolder, RAYTRACE_HOME: undefined });

  const token = ensureToken();
  assert.match(token, /^[0-9a-f]{64}$/);
  assert.equal(readToken(), token);

  const fileAsFolder = join(dir, 'not-a-directory');
  writeFileSync(fileAsFolder, 'occupied');
  assert.throws(() => ensureToken(fileAsFolder));
});
