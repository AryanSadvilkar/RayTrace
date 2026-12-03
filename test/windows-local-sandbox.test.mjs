import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { doctor } from '../src/commands.mjs';
import {
  canDownload,
  checks,
  decodeWslOutput,
  detectWsl2,
  parseWslListVerbose,
} from '../src/lima.mjs';
import * as localSandbox from '../src/local-sandbox.mjs';
import * as sandbox from '../src/sandbox.mjs';

const utf16le = (text, { bom = false } = {}) => {
  const payload = Buffer.from(text, 'utf16le');
  return bom ? Buffer.concat([Buffer.from([0xff, 0xfe]), payload]) : payload;
};

const withNulBytes = (text) => Buffer.from(text, 'utf16le').toString('latin1');

function makeWslRunner(responses) {
  const calls = [];
  const runWsl = (args) => {
    calls.push(args);
    const key = args.join(' ');
    const reply = responses[key];
    if (!reply) throw new Error(`Unexpected wsl.exe call: ${key}`);
    return typeof reply === 'function' ? reply(args) : reply;
  };
  return { runWsl, calls };
}

async function captureDoctorOutput(options) {
  const lines = [];
  const origLog = console.log;
  const origExitCode = process.exitCode;
  console.log = (...args) => lines.push(args.join(' '));
  try {
    await doctor(options);
    return lines.join('\n');
  } finally {
    console.log = origLog;
    process.exitCode = origExitCode;
  }
}

test('decodeWslOutput handles UTF-16LE buffers (with/without BOM), NUL-byte strings, and UTF-8', () => {
  assert.equal(decodeWslOutput(utf16le('Default Version: 2\r\n')), 'Default Version: 2\n');
  assert.equal(decodeWslOutput(utf16le('Default Version: 2\r\n', { bom: true })), 'Default Version: 2\n');
  assert.equal(decodeWslOutput(withNulBytes('  NAME  STATE  VERSION\r\n')), '  NAME  STATE  VERSION\n');
  assert.equal(decodeWslOutput(Buffer.from('Default Version: 2\n', 'utf8')), 'Default Version: 2\n');
  assert.equal(decodeWslOutput(''), '');
  assert.equal(decodeWslOutput(null), '');
});

test('parseWslListVerbose parses realistic UTF-16LE wsl.exe -l -v output with NUL bytes', () => {
  const table = [
    '  NAME                   STATE           VERSION',
    '* Ubuntu                 Running         2',
    '  Debian                 Stopped         2',
    '  docker-desktop-data    Stopped         2',
    '  Legacy                 Stopped         1',
  ].join('\r\n');

  const parsedFromBuffer = parseWslListVerbose(utf16le(table, { bom: true }));
  assert.deepEqual(parsedFromBuffer, [
    { name: 'Ubuntu', default: true, state: 'Running', version: 2 },
    { name: 'Debian', default: false, state: 'Stopped', version: 2 },
    { name: 'docker-desktop-data', default: false, state: 'Stopped', version: 2 },
    { name: 'Legacy', default: false, state: 'Stopped', version: 1 },
  ]);

  const parsedFromNulString = parseWslListVerbose(withNulBytes(table));
  assert.deepEqual(parsedFromNulString, parsedFromBuffer);
});

test('detectWsl2 State A: wsl.exe missing (ENOENT) recommends wsl --install from Admin PowerShell + reboot', () => {
  const { runWsl, calls } = makeWslRunner({
    '--status': { error: Object.assign(new Error('spawnSync wsl.exe ENOENT'), { code: 'ENOENT' }) },
  });

  const res = detectWsl2({ runWsl });
  assert.equal(res.state, 'unavailable');
  assert.equal(res.code, 'A');
  assert.equal(res.wslInstalled, false);
  assert.match(res.nextStep, /wsl --install/);
  assert.match(res.nextStep, /Administrator PowerShell/i);
  assert.match(res.nextStep, /reboot/i);
  assert.match(res.nextStep, /docs\/windows\.md/);
  assert.deepEqual(calls, [['--status']]);
});

test('detectWsl2 State A: non-zero status or WSL1-only without WSL2 support recommends wsl --install + reboot', () => {
  const disabledRunner = makeWslRunner({
    '--status': {
      status: 1,
      stdout: utf16le('Windows Subsystem for Linux is not enabled. Error: 0x8007019e\r\n'),
      stderr: Buffer.alloc(0),
    },
  });
  const disabledRes = detectWsl2({ runWsl: disabledRunner.runWsl });
  assert.equal(disabledRes.state, 'unavailable');
  assert.equal(disabledRes.code, 'A');
  assert.match(disabledRes.nextStep, /wsl --install/);
  assert.match(disabledRes.nextStep, /reboot/i);

  const wsl1OnlyRunner = makeWslRunner({
    '--status': {
      status: 0,
      stdout: utf16le('Default Version: 1\r\n'),
      stderr: Buffer.alloc(0),
    },
    '-l -v': {
      status: 0,
      stdout: utf16le('  NAME      STATE           VERSION\r\n* Ubuntu    Stopped         1\r\n'),
      stderr: Buffer.alloc(0),
    },
  });
  const wsl1Res = detectWsl2({ runWsl: wsl1OnlyRunner.runWsl });
  assert.equal(wsl1Res.state, 'unavailable');
  assert.equal(wsl1Res.code, 'A');
  assert.match(wsl1Res.summary, /WSL1/i);
  assert.match(wsl1Res.nextStep, /wsl --install/);
  assert.match(wsl1Res.nextStep, /reboot/i);
});

test('detectWsl2 State B: WSL2 installed with no distributions recommends wsl --install -d Ubuntu', () => {
  const { runWsl } = makeWslRunner({
    '--status': {
      status: 0,
      stdout: utf16le('Default Version: 2\r\nKernel version: 5.15.153.1\r\n', { bom: true }),
      stderr: Buffer.alloc(0),
    },
    '-l -v': {
      status: 0,
      stdout: utf16le([
        'Windows Subsystem for Linux has no installed distributions.',
        "Use 'wsl.exe --list --online' to list available distributions",
        "and 'wsl.exe --install <Distro>' to install.",
      ].join('\r\n')),
      stderr: Buffer.alloc(0),
    },
  });

  const res = detectWsl2({ runWsl });
  assert.equal(res.state, 'no_distro');
  assert.equal(res.code, 'B');
  assert.equal(res.wslInstalled, true);
  assert.equal(res.wsl2Supported, true);
  assert.match(res.nextStep, /wsl --install -d Ubuntu/);
  assert.match(res.nextStep, /docs\/windows\.md/);
});

test('detectWsl2 State B: ignores internal docker-desktop distros when no real Linux distro is installed', () => {
  const { runWsl } = makeWslRunner({
    '--status': {
      status: 0,
      stdout: utf16le('Default Version: 2\r\n'),
      stderr: Buffer.alloc(0),
    },
    '-l -v': {
      status: 0,
      stdout: utf16le('  NAME                   STATE           VERSION\r\n* docker-desktop         Running         2\r\n  docker-desktop-data    Stopped         2\r\n'),
      stderr: Buffer.alloc(0),
    },
  });

  const res = detectWsl2({ runWsl });
  assert.equal(res.state, 'no_distro');
  assert.equal(res.code, 'B');
  assert.match(res.nextStep, /wsl --install -d Ubuntu/);
});

test('detectWsl2 State C: WSL2 + distribution ready recommends running RayTrace inside WSL2 with command and docs/windows.md', () => {
  const { runWsl } = makeWslRunner({
    '--status': {
      status: 0,
      stdout: utf16le('Default Distribution: Ubuntu\r\nDefault Version: 2\r\n', { bom: true }),
      stderr: Buffer.alloc(0),
    },
    '-l -v': {
      status: 0,
      stdout: utf16le('  NAME      STATE           VERSION\r\n* Ubuntu    Running         2\r\n  Debian    Stopped         2\r\n', { bom: true }),
      stderr: Buffer.alloc(0),
    },
  });

  const res = detectWsl2({ runWsl });
  assert.equal(res.state, 'ready');
  assert.equal(res.code, 'C');
  assert.equal(res.distro, 'Ubuntu');
  assert.equal(res.distroState, 'Running');
  assert.match(res.nextStep, /run RayTrace inside WSL2/);
  assert.match(res.nextStep, /wsl -d Ubuntu/);
  assert.match(res.nextStep, /raytrace sandbox create --local/);
  assert.match(res.nextStep, /docs\/windows\.md/);
});

test('detectWsl2 State C: works with stopped non-default WSL2 distro and NUL-byte string output', () => {
  const { runWsl } = makeWslRunner({
    '--status': {
      status: 0,
      stdout: withNulBytes('Default Version: 2\r\n'),
      stderr: '',
    },
    '-l -v': {
      status: 0,
      stdout: withNulBytes('  NAME                   STATE           VERSION\r\n  docker-desktop-data    Running         2\r\n  Ubuntu-22.04           Stopped         2\r\n'),
      stderr: '',
    },
  });

  const res = detectWsl2({ runWsl });
  assert.equal(res.state, 'ready');
  assert.equal(res.distro, 'Ubuntu-22.04');
  assert.match(res.nextStep, /wsl -d Ubuntu-22\.04/);
});

test('raytrace doctor on Windows reports all 3 WSL2 states cleanly without the broken "Lima on Windows is);" string', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'raytrace-win-doctor-'));
  const oldHome = process.env.RAYTRACE_HOME;
  process.env.RAYTRACE_HOME = home;
  t.after(() => {
    if (oldHome === undefined) delete process.env.RAYTRACE_HOME;
    else process.env.RAYTRACE_HOME = oldHome;
    rmSync(home, { recursive: true, force: true });
  });

  const scenarios = [
    {
      name: 'State A (not installed)',
      responses: { '--status': { error: Object.assign(new Error('ENOENT'), { code: 'ENOENT' }) } },
      expected: [/wsl --install/, /Administrator PowerShell/i, /reboot/i],
    },
    {
      name: 'State B (no distro)',
      responses: {
        '--status': { status: 0, stdout: utf16le('Default Version: 2\r\n') },
        '-l -v': { status: 0, stdout: utf16le('Windows Subsystem for Linux has no installed distributions.\r\n') },
      },
      expected: [/wsl --install -d Ubuntu/],
    },
    {
      name: 'State C (ready)',
      responses: {
        '--status': { status: 0, stdout: utf16le('Default Version: 2\r\n') },
        '-l -v': { status: 0, stdout: utf16le('  NAME      STATE           VERSION\r\n* Ubuntu    Running         2\r\n') },
      },
      expected: [/run RayTrace inside WSL2/, /wsl -d Ubuntu/, /raytrace sandbox create --local/, /docs\/windows\.md/],
    },
  ];

  for (const scenario of scenarios) {
    const { runWsl } = makeWslRunner(scenario.responses);
    const out = await captureDoctorOutput({ platform: 'win32', runWsl });
    assert.doesNotMatch(out, /Lima on Windows is\);/, `${scenario.name}: broken cut-off sentence must be gone`);
    assert.doesNotMatch(out, /Lima on Windows is\)/, `${scenario.name}: broken cut-off sentence must be gone`);
    assert.match(out, /platform\s+Windows:/, `${scenario.name}: should show platform row`);
    assert.match(out, /lima\s+not available on native Windows/, `${scenario.name}: should show lima row`);
    assert.match(out, /wsl2\s+/, `${scenario.name}: should show wsl2 row`);
    assert.match(out, /docs\/windows\.md/, `${scenario.name}: should link docs/windows.md`);
    for (const pattern of scenario.expected) {
      assert.match(out, pattern, `${scenario.name}: missing ${pattern}`);
    }
  }
});

test('raytrace sandbox create --local on native win32 refuses early before Lima download/setup and prints matching next step', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'raytrace-win-create-'));
  const oldHome = process.env.RAYTRACE_HOME;
  const origFetch = globalThis.fetch;
  process.env.RAYTRACE_HOME = home;
  let fetchCalled = false;
  globalThis.fetch = async () => {
    fetchCalled = true;
    throw new Error('fetch should not be called on Windows local sandbox create');
  };
  t.after(() => {
    globalThis.fetch = origFetch;
    if (oldHome === undefined) delete process.env.RAYTRACE_HOME;
    else process.env.RAYTRACE_HOME = oldHome;
    rmSync(home, { recursive: true, force: true });
  });

  const cases = [
    {
      label: 'State A',
      responses: { '--status': { error: Object.assign(new Error('ENOENT'), { code: 'ENOENT' }) } },
      expected: [/does not download Lima/i, /wsl --install/, /Administrator PowerShell/i, /reboot/i, /docs\/windows\.md/],
    },
    {
      label: 'State B',
      responses: {
        '--status': { status: 0, stdout: utf16le('Default Version: 2\r\n') },
        '-l -v': { status: 0, stdout: utf16le('Windows Subsystem for Linux has no installed distributions.\r\n') },
      },
      expected: [/does not download Lima/i, /wsl --install -d Ubuntu/, /docs\/windows\.md/],
    },
    {
      label: 'State C',
      responses: {
        '--status': { status: 0, stdout: utf16le('Default Version: 2\r\n') },
        '-l -v': { status: 0, stdout: utf16le('  NAME      STATE           VERSION\r\n* Ubuntu    Running         2\r\n') },
      },
      expected: [/does not download Lima/i, /run RayTrace inside WSL2/, /wsl -d Ubuntu/, /raytrace sandbox create --local/, /docs\/windows\.md/],
    },
  ];

  for (const c of cases) {
    const { runWsl } = makeWslRunner(c.responses);

    await assert.rejects(
      () => sandbox.create({ local: true, yes: true }, { platform: 'win32', runWsl }),
      (err) => {
        for (const pattern of c.expected) assert.match(err.message, pattern, `${c.label}: ${err.message}`);
        return true;
      },
    );

    let confirmCalled = false;
    await assert.rejects(
      () => localSandbox.preflight(
        { yes: false },
        {
          confirm: async () => { confirmCalled = true; return true; },
          interactive: () => true,
          platform: 'win32',
          runWsl,
        },
      ),
      (err) => {
        for (const pattern of c.expected) assert.match(err.message, pattern, `${c.label} preflight: ${err.message}`);
        return true;
      },
    );
    assert.equal(confirmCalled, false, `${c.label}: should refuse before asking to download Lima`);

    await assert.rejects(
      () => sandbox.create({ from: 'demo', local: true }, { platform: 'win32', runWsl }),
      (err) => {
        for (const pattern of c.expected) assert.match(err.message, pattern, `${c.label} --from: ${err.message}`);
        return true;
      },
    );
  }

  assert.equal(fetchCalled, false, 'Lima release download fetch must never run on Windows');
});

test('macOS and Linux platform behavior in checks() and canDownload() remains unchanged', async () => {
  assert.equal(canDownload('win32', 'x64'), false);
  assert.equal(canDownload('darwin', 'arm64'), true);
  assert.equal(canDownload('linux', 'x64'), true);

  const macRows = await checks({ platform: 'darwin' });
  assert.equal(macRows.some((r) => r.label === 'wsl2'), false);
  assert.equal(macRows.some((r) => r.label === 'platform' && /Windows/.test(r.detail)), false);
});
