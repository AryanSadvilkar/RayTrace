import { spawnSync } from 'node:child_process';

const GUIDE = 'https://github.com/RayTrace-Inc/RayTrace/blob/main/docs/windows.md';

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
    const match = line.match(/^\s*\*?\s*(\S(?:.*?\S)?)\s{2,}\S+(?:\s+\S+)*?\s{2,}([12])\s*$/);
    if (match && !/^docker-desktop(?:-data)?$/i.test(match[1])) entries.push({ name: match[1], version: Number(match[2]) });
  }
  return entries;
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
