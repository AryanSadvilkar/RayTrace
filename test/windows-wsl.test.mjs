import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { decodeWsl, parseWslDistributions, windowsWslAdvice } from '../src/windows-wsl.mjs';

const list = (text) => () => ({ status: 0, stdout: Buffer.from(text, 'utf16le') });

test('WSL diagnostics decode Windows output and ignore Docker Desktop internal distributions', () => {
  assert.equal(decodeWsl(Buffer.from('Ubuntu\r\n', 'utf16le')), 'Ubuntu\r\n');
  assert.equal(decodeWsl(Buffer.from('Übuntu\r\n', 'utf16le')), 'Übuntu\r\n');
  assert.deepEqual(parseWslDistributions(Buffer.from('  NAME              STATE           VERSION\r\n* docker-desktop    Running         2\r\n  Ubuntu 24.04      Stopped         2\r\n  Legacy            Stopped         1\r\n', 'utf16le')),
    [{ name: 'Ubuntu 24.04', version: 2 }, { name: 'Legacy', version: 1 }]);
  assert.match(windowsWslAdvice(list('  NAME             STATE       VERSION\r\n* docker-desktop   Running     2\r\n')).fix, /install -d Ubuntu/);
});

test('WSL diagnostics distinguish version 1, version 2, and failed probes', () => {
  const header = '  NAME          STATE     VERSION\n';
  assert.match(windowsWslAdvice(list(`${header}  Ubuntu        Stopped   1\n`)).fix, /set-version/);
  assert.match(windowsWslAdvice(list(`${header}  Ubuntu        Running   2\n`)).detail, /Ubuntu/);
  assert.match(windowsWslAdvice(() => ({ status: 1, stdout: Buffer.alloc(0) })).detail, /could not be listed/);
  assert.match(windowsWslAdvice(() => ({ error: new Error('ENOENT') })).fix, /wsl --status/);
});

test('native Windows local create refuses before a Lima download with actionable guidance', { skip: process.platform !== 'win32' }, () => {
  const cli = fileURLToPath(new URL('../bin/raytrace.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [cli, 'sandbox', 'create', '--local', '--yes'], {
    encoding: 'utf8', timeout: 30000, env: { ...process.env, RAYTRACE_NO_UPDATE_CHECK: '1' },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Native Windows cannot run the local sandbox VM/);
  assert.match(result.stderr, /WSL2|wsl --/);
});
