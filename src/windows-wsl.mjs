import { spawnSync } from 'node:child_process';
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { paths } from './paths.mjs';

const GUIDE = 'https://github.com/RayTrace-Inc/RayTrace/blob/main/docs/windows.md';
const WSL_LINE = /^\s*(\*?)\s*(\S(?:.*?\S)?)\s{2,}(\S+(?:\s+\S+)*?)\s{2,}([12])\s*$/;
const tail = (file, lines = 25) => { try { return readFileSync(file, 'utf8').trimEnd().split(/\r?\n/).slice(-lines).join('\n'); } catch { return ''; } };

// WSL writes UTF-16LE even when redirected, often without a byte-order mark.
export function decodeWsl(buffer) {
  if (!buffer) return '';
  if (typeof buffer === 'string') return buffer.replace(/\0/g, '').replace(/^\uFEFF/, '');
  const bytes = Buffer.from(buffer);
  const utf16 = (bytes[0] === 0xff && bytes[1] === 0xfe) || bytes.includes(0);
  return bytes.toString(utf16 ? 'utf16le' : 'utf8').replace(/\0/g, '').replace(/^\uFEFF/, '');
}

/** WSL's final column is numeric across locales; ignore its localized header. */
export function parseWslDistributions(output) {
  const entries = [];
  for (const line of decodeWsl(output).split(/\r?\n/)) {
    const match = line.match(WSL_LINE);
    if (match && !/^docker-desktop(?:-data)?$/i.test(match[2])) entries.push({ name: match[2], version: Number(match[4]) });
  }
  return entries;
}

/** Returns the default or first WSL2 distribution name, honoring RAYTRACE_WSL_DISTRO, or null. */
export function findWslDistro(run = spawnSync) {
  const override = process.env.RAYTRACE_WSL_DISTRO?.trim();
  if (override) return override;
  const list = run('wsl.exe', ['--list', '--verbose'], { timeout: 10000, windowsHide: true });
  if (list?.error || list?.status !== 0) return null;
  let firstV2 = null;
  for (const line of decodeWsl(list.stdout).split(/\r?\n/)) {
    const match = line.match(WSL_LINE);
    if (!match) continue;
    const [, star, name, , ver] = match;
    if (/^docker-desktop(?:-data)?$/i.test(name) || Number(ver) !== 2) continue;
    if (star === '*') return name;
    if (!firstV2) firstV2 = name;
  }
  return firstV2;
}

/** Returns 'Running', 'Stopped', or null for the named WSL2 distribution. */
export function findWslDistroState(distro, run = spawnSync) {
  if (!distro) return null;
  const list = run('wsl.exe', ['--list', '--verbose'], { timeout: 10000, windowsHide: true });
  if (list?.error || list?.status !== 0) return null;
  for (const line of decodeWsl(list.stdout).split(/\r?\n/)) {
    const match = line.match(WSL_LINE);
    if (!match) continue;
    const [, , name, state, ver] = match;
    if (name === distro && Number(ver) === 2) {
      return /^running$/i.test(state.trim()) ? 'Running' : 'Stopped';
    }
  }
  return null;
}

/** Converts a Windows path (e.g. C:\Users\...) to a WSL2 /mnt/<drive>/... path; POSIX paths pass through. */
export function toWslPath(winPath) {
  if (!winPath) return winPath;
  const raw = String(winPath);
  if (raw.startsWith('/') && !raw.startsWith('//')) return raw;
  const wslUnc = raw.match(/^\\\\wsl(?:\.localhost|\$)\\[^\\]+(.*)$/i);
  if (wslUnc) return (wslUnc[1] || '/').replace(/\\/g, '/');
  const drive = raw.match(/^([A-Za-z]):(.*)$/);
  if (drive) {
    const rest = drive[2].replace(/\\/g, '/');
    if (!rest) return `/mnt/${drive[1].toLowerCase()}`;
    return `/mnt/${drive[1].toLowerCase()}${rest.startsWith('/') ? rest : `/${rest}`}`;
  }
  return raw.replace(/\\/g, '/');
}

/** Builds the argument list for running a command inside WSL2 via wsl.exe. */
export function wslCommand(distro, args, { user = 'root' } = {}) {
  return ['-d', distro, ...(user ? ['-u', user] : []), '--', ...args];
}

/**
 * Runs a command inside a WSL2 distribution via `wsl.exe -d <distro> -u root -- <args...>`.
 * Decodes UTF-8/UTF-16 output, supports stdin piping, `inherit` mode for interactive shells,
 * and `VM_LOG` logging on failure.
 */
export function wslExec(distro, args, {
  input,
  inherit = false,
  log = false,
  check = true,
  user = 'root',
  logFile = join(paths.logs, 'sandbox-vm.log'),
  run = spawnSync,
} = {}) {
  if (!distro) throw new Error('No WSL2 distribution specified.');
  const wslArgs = wslCommand(distro, args, { user });
  let fd = null;
  if (log) {
    mkdirSync(dirname(logFile), { recursive: true });
    fd = openSync(logFile, 'a');
    writeFileSync(fd, `\n=== ${new Date().toISOString()} wsl.exe ${wslArgs.join(' ')} ===\n`);
  }
  let result;
  try {
    result = run('wsl.exe', wslArgs, {
      input,
      stdio: inherit ? 'inherit' : [input === undefined ? 'ignore' : 'pipe', fd ?? 'pipe', fd ?? 'pipe'],
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: !inherit,
    });
  } finally {
    if (fd !== null) closeSync(fd);
  }
  if (result.error) throw result.error;
  const stdout = inherit || log ? result.stdout : decodeWsl(result.stdout);
  const stderr = inherit || log ? result.stderr : decodeWsl(result.stderr);
  if (check && result.status !== 0) {
    const detail = log
      ? `${tail(logFile)}\n(full log: ${logFile})`
      : (stderr.trim() || stdout.trim()).split(/\r?\n/).slice(-6).join('\n');
    throw new Error(`wsl.exe (${distro}) ${args[0] ?? 'command'} failed${detail ? `:\n${detail}` : ''}`);
  }
  return { ...result, stdout, stderr };
}

/** Read-only diagnostics. A failed WSL command is not treated as an empty list. */
export function windowsWslAdvice(run = spawnSync) {
  const list = run('wsl.exe', ['--list', '--verbose'], { timeout: 10000, windowsHide: true });
  if (list.error || list.status !== 0) return {
    detail: 'WSL distributions could not be listed.',
    fix: `Run wsl --status and follow its instructions; if WSL is missing, run wsl --install in an administrator PowerShell. See ${GUIDE}`,
  };
  const distributions = parseWslDistributions(list.stdout);
  const ready = distributions.find((item) => item.version === 2);
  if (ready) return { detail: `WSL2 distribution detected: ${ready.name}.`, fix: `Run RayTrace inside that distribution; see ${GUIDE}` };
  if (distributions.length) return { detail: 'No WSL2 distribution detected.', fix: `Convert a distribution with wsl --set-version <distribution> 2, or install Ubuntu with wsl --install -d Ubuntu. See ${GUIDE}` };
  return { detail: 'No usable Linux distribution detected.', fix: `Install Ubuntu with wsl --install -d Ubuntu, then run RayTrace inside it. See ${GUIDE}` };
}
