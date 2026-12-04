import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  decodeWsl,
  findWslDistro,
  findWslDistroState,
  parseWslDistributions,
  toWslPath,
  windowsWslAdvice,
  wslCommand,
  wslExec,
} from '../src/windows-wsl.mjs';
import { checks } from '../src/lima.mjs';
import * as local from '../src/local-sandbox.mjs';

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

test('findWslDistro selects default or first WSL2 distro, ignores docker-desktop and v1, and honors RAYTRACE_WSL_DISTRO', (t) => {
  const prev = process.env.RAYTRACE_WSL_DISTRO;
  t.after(() => {
    if (prev === undefined) delete process.env.RAYTRACE_WSL_DISTRO;
    else process.env.RAYTRACE_WSL_DISTRO = prev;
  });
  delete process.env.RAYTRACE_WSL_DISTRO;

  const header = '  NAME                   STATE           VERSION\r\n';
  // Default (*) is docker-desktop -> ignores it, ignores Legacy v1, picks Ubuntu-24.04
  assert.equal(
    findWslDistro(list(`${header}* docker-desktop         Running         2\r\n  docker-desktop-data    Stopped         2\r\n  Legacy                 Stopped         1\r\n  Ubuntu-24.04           Stopped         2\r\n  Debian                 Running         2\r\n`)),
    'Ubuntu-24.04',
  );
  // Default (*) is Debian v2 -> prefers Debian over Ubuntu
  assert.equal(
    findWslDistro(list(`${header}  Ubuntu                 Running         2\r\n* Debian                 Stopped         2\r\n`)),
    'Debian',
  );
  // No v2 distros or failed probe -> null
  assert.equal(findWslDistro(list(`${header}* docker-desktop         Running         2\r\n  Legacy                 Stopped         1\r\n`)), null);
  assert.equal(findWslDistro(() => ({ status: 1, stdout: Buffer.alloc(0) })), null);
  assert.equal(findWslDistro(() => ({ error: new Error('ENOENT') })), null);

  // State lookup
  assert.equal(findWslDistroState('Debian', list(`${header}  Ubuntu  Running  2\r\n* Debian  Stopped  2\r\n`)), 'Stopped');
  assert.equal(findWslDistroState('Ubuntu', list(`${header}  Ubuntu  Running  2\r\n`)), 'Running');
  assert.equal(findWslDistroState('Missing', list(`${header}  Ubuntu  Running  2\r\n`)), null);

  // Env override wins
  process.env.RAYTRACE_WSL_DISTRO = 'CustomDistro';
  assert.equal(findWslDistro(() => { throw new Error('should not invoke wsl.exe'); }), 'CustomDistro');
});

test('toWslPath and vmHostPath translate Windows paths and pass POSIX paths through', () => {
  assert.equal(toWslPath('C:\\Users\\Aryan\\proj'), '/mnt/c/Users/Aryan/proj');
  assert.equal(toWslPath('c:/Users/Aryan/proj'), '/mnt/c/Users/Aryan/proj');
  assert.equal(toWslPath('C:\\Users\\Aryan Sadvilkar\\OneDrive\\Desktop\\RayTrace'), '/mnt/c/Users/Aryan Sadvilkar/OneDrive/Desktop/RayTrace');
  assert.equal(toWslPath('D:\\'), '/mnt/d/');
  assert.equal(toWslPath('D:'), '/mnt/d');
  assert.equal(toWslPath('\\\\wsl.localhost\\Ubuntu\\home\\aryan\\proj'), '/home/aryan/proj');
  assert.equal(toWslPath('\\\\wsl$\\Ubuntu-24.04\\workspace\\app'), '/workspace/app');
  assert.equal(toWslPath('/tmp/proj'), '/tmp/proj');
  assert.equal(toWslPath('/mnt/c/already/posix'), '/mnt/c/already/posix');
  assert.equal(local.vmHostPath('C:\\Users\\Aryan Sadvilkar\\proj', 'win32'), '/mnt/c/Users/Aryan Sadvilkar/proj');
  assert.equal(local.vmHostPath('/home/aryan/proj', 'linux'), '/home/aryan/proj');
});

test('wslCommand and wslExec format commands, decode UTF-16/UTF-8, pipe stdin, support inherit, and write VM_LOG', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'raytrace-wsl-exec-'));
  const logFile = join(dir, 'logs', 'sandbox-vm.log');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  assert.deepEqual(
    wslCommand('Ubuntu', ['python3', '/opt/raytace/projects.py', 'list']),
    ['-d', 'Ubuntu', '-u', 'root', '--', 'python3', '/opt/raytace/projects.py', 'list'],
  );

  // UTF-16LE stdout + stdin piping
  const seen = [];
  const res = wslExec('Ubuntu', ['cat'], {
    input: 'hello',
    run: (bin, args, opts) => {
      seen.push({ bin, args, opts });
      return { status: 0, stdout: Buffer.from('ok\n', 'utf16le'), stderr: Buffer.alloc(0) };
    },
  });
  assert.equal(seen[0].bin, 'wsl.exe');
  assert.deepEqual(seen[0].args, ['-d', 'Ubuntu', '-u', 'root', '--', 'cat']);
  assert.equal(seen[0].opts.input, 'hello');
  assert.equal(seen[0].opts.windowsHide, true);
  assert.equal(res.stdout, 'ok\n');

  // Inherit mode for interactive shells
  wslExec('Ubuntu', ['python3', '/opt/raytace/projects.py', 'shell', 'rtp-1'], {
    inherit: true,
    check: false,
    run: (bin, args, opts) => {
      assert.equal(bin, 'wsl.exe');
      assert.equal(opts.stdio, 'inherit');
      assert.equal(opts.windowsHide, false);
      return { status: 0 };
    },
  });

  // Log mode failure writes VM_LOG and reports log path
  assert.throws(
    () => wslExec('Ubuntu', ['python3', 'setup.py'], {
      log: true,
      logFile,
      run: () => ({ status: 1 }),
    }),
    (err) => err.message.includes('wsl.exe (Ubuntu) python3 failed') && err.message.includes(logFile),
  );
  assert.ok(existsSync(logFile));
  assert.match(readFileSync(logFile, 'utf8'), /wsl\.exe -d Ubuntu -u root -- python3 setup\.py/);
});

test('checks() on win32 reports WSL2 readiness and prerequisites, or refuses when no WSL2 distro exists', async () => {
  // Missing WSL2 distro -> fails with actionable guidance
  const missingRows = await checks({
    platform: 'win32',
    findWsl: () => null,
    wslAdvice: () => ({ detail: 'No usable Linux distribution detected.', fix: 'Install Ubuntu with wsl --install -d Ubuntu.' }),
    checkPort: async () => false,
  });
  assert.ok(missingRows.some((r) => r.label === 'platform' && r.ok === false && /Native Windows cannot run the local sandbox VM/.test(r.detail)));

  // Ready WSL2 distro -> passes without Lima checks
  const readyRows = await checks({
    platform: 'win32',
    findWsl: () => 'Ubuntu-24.04',
    runWsl: (_distro, args) => {
      const cmd = args.join(' ');
      if (cmd.includes('python3 --version')) return { status: 0, stdout: 'Python 3.12.3\n' };
      if (cmd.includes('command -v docker')) return { status: 0, stdout: '/usr/bin/docker\n' };
      if (cmd.includes('docker info')) return { status: 0, stdout: '{"raytace-gvisor":{}}\n' };
      if (cmd.includes('ps -p 1')) return { status: 0, stdout: 'systemd\n' };
      return { status: 1, stdout: '' };
    },
    checkPort: async () => false,
  });
  assert.ok(readyRows.every((r) => r.ok !== false), `unexpected failures: ${JSON.stringify(readyRows)}`);
  assert.ok(readyRows.some((r) => r.label === 'wsl2' && r.ok === true && r.detail.includes('Ubuntu-24.04')));
  assert.ok(!readyRows.some((r) => r.label === 'lima'));

  // Missing docker & non-systemd PID 1 -> actionable fixes
  const badPrereqRows = await checks({
    platform: 'win32',
    findWsl: () => 'Ubuntu',
    runWsl: (_distro, args) => {
      const cmd = args.join(' ');
      if (cmd.includes('python3 --version')) return { status: 1, stdout: '' };
      if (cmd.includes('command -v docker')) return { status: 1, stdout: '' };
      if (cmd.includes('ps -p 1')) return { status: 0, stdout: 'init\n' };
      return { status: 1, stdout: '' };
    },
    checkPort: async () => false,
  });
  const pyRow = badPrereqRows.find((r) => r.label === 'python3 (in WSL2)');
  const dockerRow = badPrereqRows.find((r) => r.label === 'docker (in WSL2)');
  const sysRow = badPrereqRows.find((r) => r.label === 'systemd (in WSL2)');
  assert.equal(pyRow.ok, false);
  assert.match(pyRow.fix, /apt-get install -y python3/);
  assert.equal(dockerRow.ok, false);
  assert.match(dockerRow.fix, /docker\.io/);
  assert.equal(sysRow.ok, false);
  assert.match(sysRow.fix, /systemd=true/);
});

test('local-sandbox full lifecycle on win32 with mocked WSL2 distro (preflight, ensureVm/installInVm, create, list, stop, connect, destroy, deleteVm)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'raytrace-wsl-lifecycle-'));
  const prevLog = console.log;
  const output = [];
  console.log = (line = '') => output.push(String(line));
  t.after(() => {
    console.log = prevLog;
    rmSync(home, { recursive: true, force: true });
  });

  const calls = [];
  const state = {
    wslState: 'Running',
    installedVersion: null,
    viewerToken: null,
    boxes: [],
  };

  const mockRun = (bin, args, opts = {}) => {
    calls.push({ bin, args, opts });
    if (bin !== 'wsl.exe') throw new Error(`Unexpected binary on win32 WSL2 path: ${bin}`);

    if (args[0] === '--list' && args[1] === '--verbose') {
      return {
        status: 0,
        stdout: Buffer.from(`  NAME            STATE           VERSION\r\n* Ubuntu-24.04    ${state.wslState}         2\r\n`, 'utf16le'),
        stderr: Buffer.alloc(0),
      };
    }

    // Format: ['-d', distro, '-u', 'root', '--', ...cmd]
    const dashIdx = args.indexOf('--');
    const cmd = args.slice(dashIdx + 1);
    const cmdStr = cmd.join(' ');

    if (cmdStr === 'python3 --version') return { status: 0, stdout: Buffer.from('Python 3.12.3\n'), stderr: Buffer.alloc(0) };
    if (cmdStr === 'sh -c command -v docker') return { status: 0, stdout: Buffer.from('/usr/bin/docker\n'), stderr: Buffer.alloc(0) };
    if (cmdStr.startsWith('docker info')) return { status: 0, stdout: Buffer.from('{"raytace-gvisor":{}}\n'), stderr: Buffer.alloc(0) };
    if (cmdStr === 'ps -p 1 -o comm=') return { status: 0, stdout: Buffer.from('systemd\n'), stderr: Buffer.alloc(0) };
    if (cmdStr === '/usr/local/bin/runsc --version') return { status: 0, stdout: Buffer.from('runsc version release-20260817.0\n'), stderr: Buffer.alloc(0) };
    if (cmd[0] === 'systemctl' && cmd[1] === 'is-active') return { status: 0, stdout: Buffer.from('active\n'), stderr: Buffer.alloc(0) };
    if (cmdStr === 'test -S /run/raytace/events.sock') return { status: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    if (cmdStr === 'sudo iptables -S DOCKER-USER') {
      return {
        status: 0,
        stdout: Buffer.from('-A DOCKER-USER -d 192.168.5.2/32 -i br-raytace -p tcp --dport 8799 -j ACCEPT\n-A DOCKER-USER -d 192.168.0.0/16 -i br-raytace -j REJECT\n'),
        stderr: Buffer.alloc(0),
      };
    }

    if (cmdStr === 'test -f /etc/raytace/cli-setup') {
      return { status: state.installedVersion ? 0 : 1, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    }
    if (cmdStr === 'cat /etc/raytace/cli-setup') {
      return state.installedVersion
        ? { status: 0, stdout: Buffer.from(`${state.installedVersion}\n`), stderr: Buffer.alloc(0) }
        : { status: 1, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    }
    if (cmdStr.includes('setup.py')) return { status: 0, stdout: Buffer.from('Ready.\n'), stderr: Buffer.alloc(0) };
    if (cmdStr.includes('echo ') && cmdStr.includes('/etc/raytace/cli-setup')) {
      state.installedVersion = cmdStr.match(/echo\s+(\S+)\s+>/)?.[1] ?? 'done';
      return { status: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    }
    if (cmdStr.includes('/etc/raytace/viewer-token')) {
      state.viewerToken = String(opts.input ?? '').trim();
      return { status: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    }

    if (cmd[0] === 'python3' && cmd[1] === '/opt/raytace/projects.py') {
      const action = cmd[2];
      const id = cmd[3];
      if (action === 'create') {
        state.boxes.push({ id, status: 'created' });
        return { status: 0, stdout: Buffer.from('container-id\n'), stderr: Buffer.alloc(0) };
      }
      if (action === 'start') {
        const b = state.boxes.find((x) => x.id === id);
        if (b) b.status = 'running';
        return { status: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
      }
      if (action === 'stop') {
        const b = state.boxes.find((x) => x.id === id);
        if (b) b.status = 'exited';
        return { status: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
      }
      if (action === 'delete') {
        state.boxes = state.boxes.filter((x) => x.id !== id);
        return { status: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
      }
      if (action === 'list') {
        return { status: 0, stdout: Buffer.from(JSON.stringify(state.boxes)), stderr: Buffer.alloc(0) };
      }
      if (action === 'evidence') {
        return { status: 0, stdout: Buffer.from('{"table":"runtime_events"}\n'), stderr: Buffer.alloc(0) };
      }
      return { status: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    }

    if (cmdStr.includes('test -e /etc/raytace')) {
      return { status: state.installedVersion ? 0 : 1, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    }
    if (cmdStr.includes('rm -rf /etc/raytace')) {
      state.installedVersion = null;
      state.boxes = [];
      return { status: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    }

    return { status: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
  };

  const deps = {
    platform: 'win32',
    home,
    run: mockRun,
    ensureBridge: async () => {},
    maybeStarPrompt: async () => {},
    viewerToken: () => 'viewer-token-test',
    checks: (opts) => checks({ ...opts, checkPort: async () => false }),
  };

  // 1. Negative preflight when no WSL2 distro exists on win32
  await assert.rejects(
    () => local.preflight({ yes: true }, { confirm: async () => true, interactive: () => false }, {
      ...deps,
      distro: null,
      run: () => ({ status: 1, stdout: Buffer.alloc(0) }),
    }),
    /Native Windows cannot run the local sandbox VM/,
  );

  // 2. Positive preflight with mocked WSL2 distro
  await local.preflight({ yes: true }, { confirm: async () => true, interactive: () => false }, deps);

  // 3. Create (triggers ensureVm + installInVm + projects create/start/enable-claude/set-token)
  const winProjectRoot = 'C:\\Users\\Aryan Sadvilkar\\proj with spaces';
  await local.create('my-win-box', {
    root: winProjectRoot,
    files: ['README.md'],
    skipped: [],
    total: 128,
    archive: Buffer.from('fake-tar-gz'),
  }, deps);

  // Verify worker/sandbox was copied using toWslPath
  assert.ok(calls.some((c) => c.args.includes('cp') && c.args.some((a) => a.startsWith('/mnt/') && a.includes('/worker/sandbox/.'))));
  assert.ok(calls.some((c) => c.args.some((a) => a.includes('setup.py'))));
  assert.equal(state.viewerToken, 'viewer-token-test');
  assert.ok(state.installedVersion);

  const regAfterCreate = local.registry(home);
  const [boxId] = Object.keys(regAfterCreate);
  assert.match(boxId, /^rtp-[a-f0-9]{32}$/);
  assert.equal(regAfterCreate[boxId].name, 'my-win-box');
  assert.equal(regAfterCreate[boxId].root, winProjectRoot);

  // 4. List (running vs stopped)
  const listedRunning = local.localSandboxes(deps);
  assert.equal(listedRunning.vmRunning, true);
  assert.equal(listedRunning.sandboxes[0].status, 'running');

  state.wslState = 'Stopped';
  const listedStopped = local.localSandboxes(deps);
  assert.equal(listedStopped.vmRunning, false);
  assert.equal(listedStopped.sandboxes[0].status, 'stopped');
  state.wslState = 'Running';

  // 5. Connect / interactive shell uses stdio: 'inherit'
  await local.shell('my-win-box', { agent: 'claude' }, deps);
  const shellCall = calls.find((c) => c.args.includes('shell') && c.args.includes('--agent') && c.args.includes('claude'));
  assert.ok(shellCall, 'expected wsl.exe projects.py shell --agent claude call');
  assert.equal(shellCall.opts.stdio, 'inherit');
  assert.deepEqual(shellCall.args.slice(0, 5), ['-d', 'Ubuntu-24.04', '-u', 'root', '--']);

  // 6. Stop
  await local.stop('my-win-box', deps);
  assert.equal(state.boxes[0].status, 'exited');

  // 7. Destroy (--keep-logs --yes)
  await local.destroy('my-win-box', { yes: true, 'keep-logs': true }, { ask: async () => '', interactive: () => false }, deps);
  assert.deepEqual(local.registry(home), {});
  assert.ok(calls.some((c) => c.args.includes('delete') && c.args.includes('--forget-evidence')));

  // 8. deleteVm cleans up RayTrace inside WSL2 without ever unregistering the WSL2 distro
  assert.equal(local.deleteVm(deps), true);
  assert.equal(state.installedVersion, null);
  assert.ok(!calls.some((c) => c.args.includes('--unregister')), 'must never unregister user WSL2 distro');
  assert.equal(local.deleteVm(deps), false);
});
