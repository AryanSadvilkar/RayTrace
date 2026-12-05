"""The sandbox core's container mechanics: trusted host-side lifecycle of
gVisor sandboxes. Never mounted into workloads.

This module *applies* what it is given (limits, image, hooks, files); it
decides none of it. Callers are adapters: `projects.py` (the local adapter,
also the command line every host runs) and any other host layer that imports
it. What a caller may rely on is written down in CORE_API.md; change that file
and CORE_API in core/__init__.py together.
"""
import argparse
from datetime import datetime
import fcntl
import io
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import stat
import struct
import subprocess
import sys
import tarfile
import time

from core import release

LABEL = 'io.raytace.project'
FORK_OF = 'io.raytace.fork-of'
PARENT = 'io.raytace.parent'
PROJECT_ID = r'rtp-[a-f0-9]{32}'
FORK_ID = r'rtf-[a-f0-9]{32}'
SANDBOX_ID = r'rt[pf]-[a-f0-9]{32}'
SNAPSHOTS = '/home/node/.raytace/snapshots.git'
# Strict allowlist copied ONLY when auth_mode='owner_session'.
# Never includes .ssh, .aws, .npmrc, .netrc, .git-credentials, or .raytace/sandbox-token.
AUTH_ALLOWLIST = (
    '.claude/.credentials.json',
    '.claude.json',
    '.claude/settings.json',
    '.raytace-codex/config.toml',
    '.gemini/oauth_creds.json',
    '.gemini/google_accounts.json',
    '.gemini/settings.json',
    '.gemini/.env',
    '.gemini/antigravity-cli/settings.json',
    '.gemini/antigravity/antigravity_state.pbtxt',
)
# Separate internal-only opt-in (copy_sandbox_token=True) so Playground replays
# attribute transcripts back to their parent; never part of AUTH_ALLOWLIST.
SANDBOX_TOKEN_FILE = '.raytace/sandbox-token'
# Each sandbox's Claude Code hook, as enable-claude last installed it, root-only.
HOOKS = Path('/var/lib/raytace/hooks')
# Each sandbox's restricted files, as set-guardrails last left them, root-only.
GUARDRAILS = Path('/var/lib/raytace/guardrails')
GUARDRAILS_IN_SANDBOX = '/opt/raytace-claude/guardrails.json'
# Which sandbox each container is, for the fact engine (engine.py), root-only.
CONTAINERS = Path('/var/lib/raytace/containers')
# The file attribute `chattr +i` sets, and the calls that read and write it.
IMMUTABLE, GET_FLAGS, SET_FLAGS = 0x10, 0x80086601, 0x40086602
# Where this core is installed: network.py, collector.py and the rest sit
# beside the core/ package (/opt/raytace locally, a release directory elsewhere).
ROOT = Path(__file__).resolve().parent.parent
# The image sandboxes are made from when the caller names none: what setup.py's
# image step last built and wrote here, or the name it has always had.
IMAGE_FILE = Path('/etc/raytace/image')
DEFAULT_IMAGE = 'raytace-gvisor-agent'


class Limits:
    """What one sandbox may use. The core enforces these; it never picks them."""
    def __init__(self, cpus='2', memory='2g', pids=256, tmp='512m'):
        if not re.fullmatch(r'\d{1,3}(\.\d{1,2})?', str(cpus)) or not re.fullmatch(r'\d{1,6}[kmg]', str(memory)) \
                or not 0 < int(pids) <= 65536 or not re.fullmatch(r'\d{1,6}[kmg]', str(tmp)):
            raise ValueError('Invalid sandbox limits')
        self.cpus, self.memory, self.pids, self.tmp = str(cpus), str(memory), int(pids), str(tmp)

    def args(self):
        return [f'--memory={self.memory}', f'--cpus={self.cpus}', f'--pids-limit={self.pids}',
                f'--tmpfs=/tmp:rw,nosuid,nodev,size={self.tmp}']


DEFAULT_LIMITS = Limits()


def image():
    """The image a new sandbox is made from when its caller names none: the
    active release's (core/release.py), or the one setup.py last built here."""
    active = release.active()
    if active:
        return active['image']
    if IMAGE_FILE.exists():
        named = IMAGE_FILE.read_text().strip()
        if re.fullmatch(r'[a-z0-9][a-z0-9._/-]{0,127}(:[A-Za-z0-9._-]{1,128})?', named):
            return named
    return DEFAULT_IMAGE

def bridge():
    # The manager's model and transcript bridge as sandboxes reach it (network.py).
    path = Path('/etc/raytace/bridge')
    return path.read_text().strip() if path.exists() else 'http://192.168.5.2:8799'

def run(*args, **kwargs):
    return subprocess.run(args, check=True, **kwargs)

def inspect(name):
    if not re.fullmatch(PROJECT_ID, name) and not re.fullmatch(FORK_ID, name):
        raise ValueError('Invalid sandbox ID')
    data = json.loads(subprocess.check_output(['docker', 'inspect', name]))[0]
    if data['Config'].get('Labels', {}).get(LABEL) != name:
        raise ValueError('Container is not a managed RayTrace project')
    if data['HostConfig']['Runtime'] != 'raytace-gvisor':
        raise ValueError('Unexpected runtime; refusing operation')
    return data

def preflight():
    # No sandbox runs unrecorded, or with names it cannot resolve.
    for unit, does in (('raytace-collector', 'records what a sandbox runs'), ('raytace-dns', 'resolves names for sandboxes')):
        if subprocess.run(['systemctl', 'is-active', '--quiet', unit]).returncode:
            sys.exit(f'RayTrace: {unit}, which {does}, is not running on this host; no sandbox is started without it.')
    run('python3', str(ROOT / 'network.py'))

def remember(name):
    """Tells the fact engine which sandbox a container is: where its project
    and home folders are on this host and, once it runs, its address on the
    sandbox network (which is how a DNS lookup is known to be its own). gVisor
    names a container by its id alone, so without this the engine sees calls
    and cannot tell whose files they are. Written again at every start: the
    address is given then."""
    state = inspect(name)
    mount = lambda suffix: subprocess.check_output(['docker', 'volume', 'inspect', '-f', '{{.Mountpoint}}', name+'-'+suffix], text=True).strip()
    addresses = [joined.get('IPAddress') for joined in (state.get('NetworkSettings', {}).get('Networks') or {}).values()]
    labels = state['Config'].get('Labels', {})
    record = {'id': name, 'workspace': mount('workspace'), 'home': mount('home'),
              'ip': next(filter(None, addresses), None), 'fork_of': labels.get(FORK_OF),
              'parent': labels.get(PARENT)}
    CONTAINERS.mkdir(parents=True, exist_ok=True, mode=0o700)
    staged = CONTAINERS / (state['Id']+'.new')
    staged.write_text(json.dumps(record))
    staged.replace(CONTAINERS / (state['Id']+'.json'))

def predates_collector(state):
    """Whether a running sandbox started before the collector did. gVisor
    connects to the collector once, at start, and never reconnects, so such a
    sandbox reports nothing: its commands would run unrecorded."""
    if not state['State']['Running']:
        return False
    shown = subprocess.check_output(['systemctl', 'show', 'raytace-collector', '-p', 'ActiveEnterTimestamp',
                                     '--timestamp=unix'], text=True).strip()
    collector = float(shown.partition('@')[2] or 0)
    # Docker's RFC 3339 time, nanoseconds cut to what fromisoformat reads.
    started = re.sub(r'(\.\d{6})\d*', r'\1', state['State']['StartedAt']).replace('Z', '+00:00')
    return datetime.fromisoformat(started).timestamp() < collector

def validate_archive(path):
    total = 0
    with tarfile.open(path, 'r:gz') as archive:
        for item in archive:
            parts = PurePosixPath(item.name)
            if parts.is_absolute() or '..' in parts.parts or not item.isfile():
                raise ValueError('Archive contains unsafe path or non-regular file')
            total += item.size
            if total > 256 * 1024 * 1024:
                raise ValueError('Import exceeds 256 MiB')

def stage_archive(sid):
    """The import archive from stdin, written once to /tmp/<id>.tar.gz."""
    path = '/tmp/'+sid+'.tar.gz'
    limit = 300 * 1024 * 1024
    with open(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'wb') as out:
        total = 0
        while chunk := sys.stdin.buffer.read(1024 * 1024):
            total += len(chunk)
            if total > limit:
                raise ValueError('Import archive exceeds 300 MiB')
            out.write(chunk)
    return path

# Codex and Gemini CLI the same: no approval prompts, and none of their own
# sandboxing, which the sandbox already is (and gVisor would not let them set up).
# What `shell --agent` starts: the agent's name and its command line.
AGENTS = {'claude': ('Claude Code', 'claude --dangerously-skip-permissions'),
          'codex': ('Codex', 'codex --dangerously-bypass-approvals-and-sandbox'),
          'gemini': ('Gemini CLI', 'gemini --yolo'),
          'agy': ('Antigravity CLI', 'agy --dangerously-skip-permissions')}
CODEX_MANAGED = b'approval_policy = "never"\nsandbox_mode = "danger-full-access"\n'
GEMINI_MANAGED = (json.dumps({
    'general': {'disableAutoUpdate': True},
    'tools': {'autoAccept': True},
    'hooks': {
        'BeforeTool': [{
            'matcher': 'run_shell_command|shell|read_file|read_many_files|write_file|edit_file|replace',
            'hooks': [{'name': 'raytrace-guardrails', 'type': 'command', 'command': 'node /opt/raytace-gemini/hook.mjs', 'timeout': 5000}],
        }],
        'AfterTool': [{
            'matcher': 'read_file|read_many_files|write_file|edit_file|replace',
            'hooks': [{'name': 'raytrace-tool-end', 'type': 'command', 'command': 'node /opt/raytace-gemini/hook.mjs', 'timeout': 5000}],
        }],
    },
}, indent=2) + '\n').encode()
GEMINI_HOOK = b"""#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

let input;
try { input = JSON.parse(readFileSync(0, 'utf8')); } catch { process.exit(0); }

const workspace = (process.env.RAYTRACE_WORKSPACE || '/workspace').replace(/\\\\+/g, '/').replace(/[/]+$/, '');
const inside = (named) => {
  if (typeof named !== 'string' || !named) return null;
  const path = resolve(input.cwd || workspace, named).replace(/\\\\+/g, '/');
  return path.startsWith(workspace + '/') ? path.slice(workspace.length + 1) : null;
};

let restricted = [];
let blocked = [];
try {
  const lists = JSON.parse(readFileSync(process.env.RAYTRACE_GUARDRAILS_FILE || '/opt/raytace-claude/guardrails.json', 'utf8'));
  if (Array.isArray(lists.restricted)) restricted = lists.restricted.filter((f) => typeof f === 'string' && f);
  if (Array.isArray(lists.blocked)) blocked = lists.blocked.filter((f) => typeof f === 'string' && f);
} catch {}

const tool = String(input.tool_name || '');
const args = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
const callId = typeof input.call_id === 'string' ? input.call_id : (typeof input.tool_use_id === 'string' ? input.tool_use_id : '');
const named = args.file_path ?? args.absolute_path ?? args.path;
const isWriteTool = /^(?:write_file|edit_file|replace)$/i.test(tool);
const isShellTool = /^(?:run_shell_command|shell)$/i.test(tool);
const isAfter = input.hook_event_name === 'AfterTool';

if (isAfter) {
  const path = inside(named);
  if (path && /^[A-Za-z0-9_-]{1,128}$/.test(callId)) {
    try { execFileSync('/bin/true', ['raytrace-tool', 'end', tool, path], { env: { ...process.env, RAYTRACE_CALL_ID: callId }, stdio: 'ignore', timeout: 2000 }); } catch {}
  }
  process.exit(0);
}

if (!isShellTool && typeof named === 'string') {
  const path = inside(named);
  if (path && isWriteTool && restricted.includes(path)) {
    process.stdout.write(JSON.stringify({
      decision: 'deny',
      reason: `RayTrace: ${path} is restricted by this project's owner and cannot be changed.`,
    }));
    process.exit(0);
  }
  if (path && /^[A-Za-z0-9_-]{1,128}$/.test(callId)) {
    try { execFileSync('/bin/true', ['raytrace-tool', 'begin', tool, path], { env: { ...process.env, RAYTRACE_CALL_ID: callId }, stdio: 'ignore', timeout: 2000 }); } catch {}
  }
}

if (isShellTool && typeof args.command === 'string' && blocked.length) {
  const firstWord = args.command.trim().split(/\\s+/)[0]?.split('/').pop();
  if (firstWord && blocked.includes(firstWord)) {
    process.stdout.write(JSON.stringify({
      decision: 'deny',
      reason: `RayTrace: ${firstWord} is blocked by this project's owner and cannot be run.`,
    }));
    process.exit(0);
  }
}

process.stdout.write(JSON.stringify({ decision: 'allow' }));
"""
def _relay_script(agent, port, label):
    return (f"""#!/usr/bin/env node
import {{ createServer }} from 'node:http';
import {{ readFileSync }} from 'node:fs';

const broker = (process.env.RAYTRACE_BROKER || 'http://192.168.5.2:8799').replace(/\\/+$/, '');
const sessionId = process.env.RAYTRACE_SESSION || '';
const startedAt = new Date().toISOString();
const tokenPath = (process.env.HOME || '/home/node') + '/.raytace/sandbox-token';
const readToken = () => {{ try {{ return readFileSync(tokenPath, 'utf8').trim(); }} catch {{ return ''; }} }};

const server = createServer(async (req, res) => {{
  try {{
    const chunks = [];
    for await (const part of req) chunks.push(part);
    const body = chunks.length ? Buffer.concat(chunks) : undefined;
    const headers = Object.fromEntries(Object.entries(req.headers).filter(([k]) => !['host', 'content-length', 'connection'].includes(k)));
    const token = readToken();
    if (token) headers['x-raytace-sandbox-token'] = token;
    if (sessionId) headers['x-raytace-session-id'] = sessionId;
    headers['x-raytace-session-started-at'] = startedAt;
    headers['x-raytace-agent'] = {json.dumps(agent)};
    const upstream = await fetch(`${{broker}}${{req.url}}`, {{
      method: req.method,
      headers,
      body: ['GET', 'HEAD'].includes(req.method || '') ? undefined : body,
      duplex: 'half',
    }});
    const outHeaders = Object.fromEntries(upstream.headers);
    delete outHeaders['content-encoding'];
    delete outHeaders['transfer-encoding'];
    res.writeHead(upstream.status, outHeaders);
    if (!upstream.body) {{ res.end(); return; }}
    for await (const chunk of upstream.body) res.write(chunk);
    res.end();
  }} catch (err) {{
    if (!res.headersSent) res.writeHead(502, {{ 'content-type': 'application/json' }});
    res.end(JSON.stringify({{ error: `RayTrace {label} relay error: ${{err.message}}` }}));
  }}
}});

server.on('error', (err) => {{ if (err.code === 'EADDRINUSE') process.exit(0); console.error(err); process.exit(1); }});
server.listen({port}, '127.0.0.1');
""").encode()


GEMINI_RELAY = _relay_script('gemini', 18797, 'Gemini')
AGY_RELAY = _relay_script('agy', 18798, 'Antigravity')

AGY_HOOKS_CONFIG = (json.dumps({
    'raytrace-guardrails': {
        'PreToolUse': [{
            'matcher': 'run_command|view_file|view_file_outline|view_code_item|write_to_file|replace_file_content|multi_replace_file_content|read_file|write_file|edit_file|replace|run_shell_command|shell',
            'hooks': [{'type': 'command', 'command': 'node /opt/raytace-agy/hook.mjs', 'timeout': 5}],
        }],
        'PostToolUse': [{
            'matcher': 'view_file|view_file_outline|view_code_item|write_to_file|replace_file_content|multi_replace_file_content|read_file|write_file|edit_file|replace',
            'hooks': [{'type': 'command', 'command': 'node /opt/raytace-agy/hook.mjs', 'timeout': 5}],
        }],
    },
}, indent=2) + '\n').encode()

AGY_HOOK = b"""#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

let input;
try { input = JSON.parse(readFileSync(0, 'utf8')); } catch { process.exit(0); }

const workspace = (process.env.RAYTRACE_WORKSPACE || '/workspace').replace(/\\\\+/g, '/').replace(/[/]+$/, '');
const inside = (named) => {
  if (typeof named !== 'string' || !named) return null;
  const path = resolve(input.cwd || workspace, named).replace(/\\\\+/g, '/');
  return path.startsWith(workspace + '/') ? path.slice(workspace.length + 1) : null;
};

let restricted = [];
let blocked = [];
try {
  const lists = JSON.parse(readFileSync(process.env.RAYTRACE_GUARDRAILS_FILE || '/opt/raytace-claude/guardrails.json', 'utf8'));
  if (Array.isArray(lists.restricted)) restricted = lists.restricted.filter((f) => typeof f === 'string' && f);
  if (Array.isArray(lists.blocked)) blocked = lists.blocked.filter((f) => typeof f === 'string' && f);
} catch {}

const toolCall = input.toolCall && typeof input.toolCall === 'object' ? input.toolCall : {};
const tool = String(toolCall.name || input.tool_name || '');
const args = (toolCall.args && typeof toolCall.args === 'object' ? toolCall.args
  : input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {});
const callId = typeof toolCall.id === 'string' ? toolCall.id
  : (typeof input.call_id === 'string' ? input.call_id : (typeof input.tool_use_id === 'string' ? input.tool_use_id : ''));
const named = args.TargetFile ?? args.AbsolutePath ?? args.File ?? args.file_path ?? args.absolute_path ?? args.path;
const commandLine = args.CommandLine ?? args.command ?? args.cmd;
const isWriteTool = /^(?:write_to_file|replace_file_content|multi_replace_file_content|write_file|edit_file|replace)$/i.test(tool);
const isShellTool = /^(?:run_command|run_shell_command|shell)$/i.test(tool);
const eventName = String(input.hookEventName || input.hook_event_name || '');
const isAfter = eventName === 'PostToolUse' || eventName === 'AfterTool';

if (isAfter) {
  const path = inside(named);
  if (path && /^[A-Za-z0-9_-]{1,128}$/.test(callId)) {
    try { execFileSync('/bin/true', ['raytrace-tool', 'end', tool, path], { env: { ...process.env, RAYTRACE_CALL_ID: callId }, stdio: 'ignore', timeout: 2000 }); } catch {}
  }
  process.stdout.write('{}');
  process.exit(0);
}

if (!isShellTool && typeof named === 'string') {
  const path = inside(named);
  if (path && isWriteTool && restricted.includes(path)) {
    process.stdout.write(JSON.stringify({
      decision: 'deny',
      reason: `RayTrace: ${path} is restricted by this project's owner and cannot be changed.`,
    }));
    process.exit(0);
  }
  if (path && /^[A-Za-z0-9_-]{1,128}$/.test(callId)) {
    try { execFileSync('/bin/true', ['raytrace-tool', 'begin', tool, path], { env: { ...process.env, RAYTRACE_CALL_ID: callId }, stdio: 'ignore', timeout: 2000 }); } catch {}
  }
}

if (isShellTool && typeof commandLine === 'string' && blocked.length) {
  const firstWord = commandLine.trim().split(/\\s+/)[0]?.split('/').pop();
  if (firstWord && blocked.includes(firstWord)) {
    process.stdout.write(JSON.stringify({
      decision: 'deny',
      reason: `RayTrace: ${firstWord} is blocked by this project's owner and cannot be run.`,
    }));
    process.exit(0);
  }
}

process.stdout.write(JSON.stringify({ decision: 'allow' }));
"""

AGY_SETTINGS_SYNC = b"""#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const home = process.env.HOME || '/home/node';
const configDir = join(home, '.gemini', 'config');
const cliDir = join(home, '.gemini', 'antigravity-cli');
mkdirSync(configDir, { recursive: true, mode: 0o700 });
mkdirSync(cliDir, { recursive: true, mode: 0o700 });

try {
  const managedHooks = JSON.parse(readFileSync('/opt/raytace-agy/hooks.json', 'utf8'));
  const hooksPath = join(configDir, 'hooks.json');
  let existingHooks = {};
  try { existingHooks = JSON.parse(readFileSync(hooksPath, 'utf8')); } catch {}
  if (!existingHooks || typeof existingHooks !== 'object' || Array.isArray(existingHooks)) existingHooks = {};
  writeFileSync(hooksPath, JSON.stringify({ ...existingHooks, ...managedHooks }, null, 2) + '\\n', { mode: 0o600 });
} catch {}

try {
  const settingsPath = join(cliDir, 'settings.json');
  let settings = {};
  try { settings = JSON.parse(readFileSync(settingsPath, 'utf8')); } catch {}
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) settings = {};
  const next = {
    ...settings,
    toolPermission: 'always-proceed',
    agentMode: settings.agentMode || 'accept-edits',
    enableTerminalSandbox: false,
  };
  const hasApiKey = Boolean((process.env.GEMINI_API_KEY || process.env.AGY_API_KEY || process.env.ANTIGRAVITY_API_KEY || '').trim());
  const useAdc = String(process.env.AGY_ADC_AUTH || '').toLowerCase() === 'true';
  if (hasApiKey && !useAdc) {
    next.modelProvider = 'gemini';
  } else if (next.modelProvider === 'gemini') {
    delete next.modelProvider;
  }
  writeFileSync(settingsPath, JSON.stringify(next, null, 2) + '\\n', { mode: 0o600 });
} catch {}
"""

def install_claude_hooks(container, hook):
    """The hook script, root-owned, with Claude Code's managed settings, which
    user and project settings cannot override, and Codex/Gemini CLI managed
    configs: the agent can read them, not change them. Re-running replaces
    them with the current version."""
    if not 0 < len(hook) <= 262144:
        raise ValueError('Expected the hook script')
    command = 'node /opt/raytace-claude/hook.mjs'
    # No permission prompts for any Claude Code session here: the sandbox is
    # what contains the agent, and the hook still refuses restricted files.
    settings = json.dumps({'permissions': {'defaultMode': 'bypassPermissions'}, 'skipDangerousModePermissionPrompt': True, 'hooks': {
        # Bash for the call id; the file tools so an edit to a restricted file is refused (see guardrails())
        # and so the recorder knows which call is at the file (Read as well: claude-hook.mjs announce()).
        'PreToolUse': [{'matcher': 'Bash|Read|Write|Edit|MultiEdit|NotebookEdit', 'hooks': [{'type': 'command', 'command': command, 'timeout': 5}]}],
        **{event: [{**({'matcher': '*'} if event == 'PostToolUse' else {}),
                    'hooks': [{'type': 'command', 'command': command, 'timeout': 15}]}]
           for event in ('UserPromptSubmit', 'PostToolUse', 'Stop', 'SubagentStop', 'SessionEnd')}}}, indent=2).encode()
    # Written by root from inside the container: docker cp does not keep
    # owners under gVisor, and a node-owned hook is one the agent can edit.
    # Needs the container running. Files an older install left node-owned
    # are emptied by node, then their directories removed by root.
    subprocess.run(['docker', 'exec', '-u', '1000', container, 'sh', '-c',
        'rm -rf /opt/raytace-claude/* /etc/claude-code/* /etc/codex/* /etc/gemini-cli/* /opt/raytace-gemini/* /opt/raytace-agy/*'], stderr=subprocess.DEVNULL)
    for path, content in (('/opt/raytace-claude/hook.mjs', hook), ('/etc/claude-code/managed-settings.json', settings),
                          ('/etc/codex/managed_config.toml', CODEX_MANAGED),
                          ('/etc/gemini-cli/settings.json', GEMINI_MANAGED),
                          ('/opt/raytace-gemini/hook.mjs', GEMINI_HOOK),
                          ('/opt/raytace-gemini/relay.mjs', GEMINI_RELAY),
                          ('/opt/raytace-agy/hooks.json', AGY_HOOKS_CONFIG),
                          ('/opt/raytace-agy/hook.mjs', AGY_HOOK),
                          ('/opt/raytace-agy/sync-settings.mjs', AGY_SETTINGS_SYNC),
                          ('/opt/raytace-agy/relay.mjs', AGY_RELAY)):
        write_as_root(container, path, content)

def write_as_root(container, path, content):
    """A root-owned file inside a running sandbox, which its agent can read and not change."""
    directory = path.rsplit('/', 1)[0]
    run('docker', 'exec', '-i', '-u', '0', container, 'sh', '-c',
        f'if [ -O {directory} ]; then :; else rm -rf {directory}; fi; mkdir -p -m 755 {directory} && '
        f'cat > {path}.new && chmod 644 {path}.new && mv {path}.new {path}', input=content)

def lock(root, path, on):
    """Locks or unlocks one project file from the host, or with on=None only
    looks. Locked is root's, read-only and immutable: nothing in the sandbox
    can write, replace, rename or delete it, whatever tool tries, and it still
    reads. Returns whether the file is now locked. The agent names its own
    folders, so every step of the path is opened without following links: a
    link out of the project is never touched."""
    at = os.open(root, os.O_RDONLY | os.O_DIRECTORY)
    try:
        parts = PurePosixPath(path).parts
        for index, part in enumerate(parts):
            last = index == len(parts) - 1
            below = os.open(part, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | (0 if last else os.O_DIRECTORY), dir_fd=at)
            os.close(at)
            at = below
        mode = os.fstat(at).st_mode
        if not stat.S_ISREG(mode):
            return False
        flags = struct.unpack('i', fcntl.ioctl(at, GET_FLAGS, struct.pack('i', 0)))[0]
        locked = bool(flags & IMMUTABLE)
        if on is None or on == locked:
            return locked
        runs = mode & 0o111
        if on:
            os.fchown(at, 0, 0)
            os.fchmod(at, 0o555 if runs else 0o444)
            fcntl.ioctl(at, SET_FLAGS, struct.pack('i', flags | IMMUTABLE))
        else:
            fcntl.ioctl(at, SET_FLAGS, struct.pack('i', flags & ~IMMUTABLE))
            os.fchown(at, 1000, 1000)
            os.fchmod(at, 0o755 if runs else 0o644)
        return on
    except OSError:
        return False
    finally:
        os.close(at)

def present(root, path):
    """Whether a project path is a regular file, without following a link at any step."""
    try:
        at = os.open(root, os.O_RDONLY | os.O_DIRECTORY)
    except OSError:
        return False
    try:
        parts = PurePosixPath(path).parts
        for part in parts[:-1]:
            below = os.open(part, os.O_RDONLY | os.O_NOFOLLOW | os.O_DIRECTORY, dir_fd=at)
            os.close(at)
            at = below
        return bool(parts) and stat.S_ISREG(os.stat(parts[-1], dir_fd=at, follow_symlinks=False).st_mode)
    except OSError:
        return False
    finally:
        os.close(at)

def guardrails(sid, state, restricted=None, watched=None, blocked=None):
    """Applies a sandbox's restricted files: the new list, or the stored one
    again. The Claude Code hook gets the list at once and refuses the edit
    with the reason. The lock that holds for every tool is put on only while
    the sandbox is stopped, so from its next start: gVisor keeps what it knows
    of a file while it runs, and a file locked under it stops being readable.
    A file no longer restricted is unlocked now. `watched` are the files whose
    owner wants to hear of a read or a change: the hook reports an attempt on
    them and nothing is locked. `blocked` are the programs the hook refuses
    to start (None keeps the stored list). Returns {hook: the hook has the
    list, read_only: the files locked, restricted and watched: the lists as
    they now are, missing: listed paths that are not a file in the project}."""
    GUARDRAILS.mkdir(parents=True, exist_ok=True, mode=0o700)
    stored = GUARDRAILS / (sid+'.json')
    kept = json.loads(stored.read_text()) if stored.exists() else {}
    before = kept.get('restricted', [])
    if restricted is None:
        restricted = before
    if watched is None:
        watched = kept.get('watched', [])
    if blocked is None:
        blocked = kept.get('blocked', [])
    root = subprocess.check_output(['docker', 'volume', 'inspect', '-f', '{{.Mountpoint}}', sid+'-workspace'], text=True).strip()
    running = state['State']['Running']
    for path in set(before) - set(restricted):
        lock(root, path, False)
    read_only = [path for path in restricted if lock(root, path, None if running else True)]
    lists = json.dumps({'restricted': restricted, 'watched': watched, 'blocked': blocked})
    stored.write_text(lists)
    if running and (restricted or before or watched or kept.get('watched') or blocked or kept.get('blocked')):
        write_as_root(sid, GUARDRAILS_IN_SANDBOX, lists.encode())
    return {'hook': bool(running), 'read_only': read_only, 'restricted': restricted, 'watched': watched,
            'missing': [path for path in [*restricted, *watched] if not present(root, path)]}

def as_node(container, *command, data=None, check=True):
    """Runs a command in a sandbox as its agent user, never root."""
    return subprocess.run(['docker', 'exec', *(['-i'] if data is not None else []), '-u', '1000', container, *command],
        input=data, check=check, capture_output=True).stdout

def start_container(name):
    """docker exec needs a running container. A sandbox stopped since it
    was recorded (host restart, idle stop) is started again for the work
    below; starting one that already runs is a no-op."""
    run('docker', 'start', name, stdout=subprocess.DEVNULL)

def container_args(name, labels, limits=None, image_name=None, env_volume=False):
    """`docker create` arguments for one sandbox: gVisor, the sandbox network,
    no capabilities, the agent user, the given limits, its volumes and the
    host's resolver. Projects and forks are made the same way."""
    limits = limits or DEFAULT_LIMITS
    mounts = [
        '--mount=type=volume,src='+name+'-workspace,dst=/workspace',
        '--mount=type=volume,src='+name+'-home,dst=/home/node',
    ]
    if env_volume:
        mounts.append('--mount=type=volume,src='+name+'-env,dst=/opt/env')
    return ['docker', 'create', '--name', name, *labels, '--runtime=raytace-gvisor',
        '--label', 'io.raytace.storage=volumes-v1',
        '--network=raytace-egress', '--cap-drop=ALL', '--security-opt=no-new-privileges',
        '--user=1000:1000', *limits.args(),
        *mounts,
        '--mount=type=bind,src=/etc/raytace/resolv.conf,dst=/etc/resolv.conf,readonly',
        # Session marker on PID 1: env is inherited across fork/exec, so
        # every process in this sandbox carries it without the collector
        # reconstructing a process tree. Read back by the allowlist in
        # collector.py. Session scope only -- a per-call RAYTRACE_CALL_ID
        # has to be stamped by whatever spawns the command, and inside
        # this sandbox that is Codex, not RayTrace.
        '--env', 'RAYTRACE_SESSION='+name, '--env', 'RAYTRACE_BROKER='+bridge(),
        '--workdir=/workspace', '--entrypoint=/bin/sleep',
        image_name or image(), 'infinity']


def seed_volume(volume_name, source_dir):
    """Populates a freshly created Docker volume from a host directory using
    reflink Copy-on-Write when the filesystem supports it (`cp -a --reflink=auto`)."""
    src = Path(source_dir)
    if not src.is_dir():
        raise ValueError(f'Seed directory does not exist: {source_dir}')
    mountpoint = subprocess.check_output(
        ['docker', 'volume', 'inspect', '-f', '{{.Mountpoint}}', volume_name],
        text=True, timeout=20,
    ).strip()
    if not mountpoint or not Path(mountpoint).is_dir():
        raise ValueError(f'Volume mountpoint missing for {volume_name}')
    run('cp', '-a', '--reflink=auto', f'{src}/.', mountpoint)


def create_container(name, labels, limits=None, image_name=None, env_volume=False, seed_env_dir=None):
    """The sandbox's volumes (workspace, home, and optionally env) and its container
    (not started); returns its container id."""
    if seed_env_dir is not None:
        env_volume = True
    suffixes = ('workspace', 'home', 'env') if env_volume else ('workspace', 'home')
    for suffix in suffixes:
        run('docker', 'volume', 'create', *labels, name+'-'+suffix, stdout=subprocess.DEVNULL)
    if seed_env_dir is not None:
        seed_volume(name+'-env', seed_env_dir)
    return subprocess.check_output(container_args(name, labels, limits, image_name, env_volume=env_volume), text=True).strip()

def image_of(name):
    """The image a sandbox was made from, so its children match it (None: image())."""
    return inspect(name).get('Config', {}).get('Image') or None

def safe_path(path):
    parts = PurePosixPath(path)
    if not path or len(path) > 1024 or parts.is_absolute() or '..' in parts.parts or '\0' in path:
        raise ValueError('Invalid workspace path: ' + path[:80])
    return '/workspace/' + str(parts)

def safe_cwd(cwd):
    """Validates a working directory inside /workspace."""
    if cwd is None:
        return '/workspace'
    if not isinstance(cwd, str) or not cwd or len(cwd) > 1024 or '\0' in cwd:
        raise ValueError('Invalid cwd')
    parts = PurePosixPath(cwd)
    if not parts.is_absolute() or '..' in parts.parts:
        raise ValueError('cwd must stay under /workspace')
    norm = str(parts)
    if norm != '/workspace' and not norm.startswith('/workspace/'):
        raise ValueError('cwd must stay under /workspace')
    return norm

def _copy_home_allowlist(parent_home, child_home, paths):
    """Copies only allowlisted regular files from `parent_home` into `child_home`.
    Symlinks and escaping paths are strictly skipped."""
    src_root = Path(parent_home).resolve()
    dst_root = Path(child_home)
    copied = []
    for rel in paths:
        src = Path(parent_home) / rel
        try:
            st = os.lstat(src)
        except OSError:
            continue
        if not stat.S_ISREG(st.st_mode):
            continue
        try:
            src.resolve().relative_to(src_root)
        except ValueError:
            continue
        dst = dst_root / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        try:
            p_st = os.lstat(src.parent)
            os.chown(dst.parent, p_st.st_uid, p_st.st_gid)
            os.chmod(dst.parent, stat.S_IMODE(p_st.st_mode))
        except OSError:
            pass
        shutil.copy2(src, dst)
        try:
            os.chown(dst, st.st_uid, st.st_gid)
            os.chmod(dst, stat.S_IMODE(st.st_mode))
        except OSError:
            pass
        copied.append(rel)
    return copied

def exec_in_sandbox(sid, request, env_file=None):
    """Generic bounded execution inside a sandbox container (`rtp-*` or `rtf-*`).

    Request JSON:
      {argv: [str, ...], cwd?: "/workspace/...", timeout_seconds?: 1..1800,
       mode?: "stream" | "capture", max_output_bytes?: 20000}

    - mode="stream": streams container stdout line-by-line to host stdout and
      returns the container process exit code (int).
    - mode="capture": runs to completion/timeout and returns
      {"exit_code": int, "timed_out": bool, "output": str}.
    """
    if not re.fullmatch(SANDBOX_ID, sid):
        raise ValueError('Invalid sandbox ID')
    inspect(sid)
    if not isinstance(request, dict):
        raise ValueError('Invalid exec request')
    argv = request.get('argv')
    if not isinstance(argv, list) or not argv or len(argv) > 256 or not all(
            isinstance(arg, str) and '\0' not in arg for arg in argv):
        raise ValueError('argv must be a non-empty list of strings')
    cwd = safe_cwd(request.get('cwd'))
    timeout_seconds = request.get('timeout_seconds', 600)
    if isinstance(timeout_seconds, bool) or not isinstance(timeout_seconds, int) or not 1 <= timeout_seconds <= 1800:
        raise ValueError('timeout_seconds must be an integer between 1 and 1800')
    mode = request.get('mode', 'stream')
    if mode not in ('stream', 'capture'):
        raise ValueError('mode must be "stream" or "capture"')
    max_output_bytes = request.get('max_output_bytes', 20000)
    if isinstance(max_output_bytes, bool) or not isinstance(max_output_bytes, int) or not 1 <= max_output_bytes <= 1048576:
        raise ValueError('max_output_bytes must be an integer between 1 and 1048576')
    env_args = ['--env-file', str(env_file)] if env_file else []
    cmd = ['docker', 'exec', *env_args, '-u', '1000', '-w', cwd, sid,
           'timeout', '-k', '5', str(timeout_seconds), *argv]
    if mode == 'stream':
        return subprocess.call(cmd, stdin=subprocess.DEVNULL)
    result = subprocess.run(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    output = result.stdout[-max_output_bytes:].decode('utf-8', 'replace')
    return {'exit_code': result.returncode, 'timed_out': result.returncode in (124, 137), 'output': output}

def collect_snapshots(child_sid, original, parent_sid=None):
    """Bundles the child's snapshots.git into its parent under refs/forks/<child-id>/*
    and returns {final, changes}. Accepts both rtp-* and rtf-* children and verifies
    that the child's io.raytace.fork-of (or io.raytace.parent) label matches `parent_sid`
    when given."""
    if not re.fullmatch(SANDBOX_ID, child_sid):
        raise ValueError('Invalid sandbox ID')
    if not isinstance(original, str) or not re.fullmatch(r'[0-9a-f]{40}', original):
        raise ValueError('Invalid original commit')
    state = inspect(child_sid)
    labels = state['Config'].get('Labels', {})
    actual_parent = labels.get(FORK_OF) or labels.get(PARENT) or ''
    if not re.fullmatch(SANDBOX_ID, actual_parent):
        raise ValueError('Sandbox has no parent label')
    if parent_sid is not None and actual_parent != parent_sid:
        raise ValueError('Child sandbox parent label does not match target parent')
    start_container(actual_parent)
    start_container(child_sid)
    refs = as_node(child_sid, 'git', '--git-dir=' + SNAPSHOTS, 'for-each-ref', '--format=%(refname)', check=False)
    if not refs.strip():
        return {'final': None, 'changes': []}
    bundle = as_node(child_sid, 'sh', '-c', 'git --git-dir="$1" bundle create - --all 2>/dev/null', 'sh', SNAPSHOTS)
    if not bundle:
        return {'final': None, 'changes': []}
    as_node(actual_parent, 'sh', '-c', 'cat > /tmp/fork.bundle && git --git-dir="$1" fetch -q /tmp/fork.bundle "+refs/heads/*:refs/forks/$2/*"; '
        'status=$?; rm -f /tmp/fork.bundle; exit $status', 'sh', SNAPSHOTS, child_sid, data=bundle)
    final = as_node(actual_parent, 'sh', '-c', 'git --git-dir="$1" for-each-ref --format="%(objectname)" "refs/forks/$2/"', 'sh', SNAPSHOTS, child_sid).decode().split()[0]
    stats = as_node(actual_parent, 'git', '--git-dir=' + SNAPSHOTS, 'diff', '--no-renames', '-z', '--numstat', original, final).decode()
    statuses = as_node(actual_parent, 'git', '--git-dir=' + SNAPSHOTS, 'diff', '--no-renames', '-z', '--name-status', original, final).decode().split('\0')
    counts = {}
    for entry in filter(None, stats.split('\0')):
        added, removed, path = entry.split('\t', 2)
        counts[path] = (None if added == '-' else int(added), None if removed == '-' else int(removed))
    changes = [{'path': statuses[i + 1], 'status': statuses[i], 'added': counts.get(statuses[i + 1], (None, None))[0],
                'removed': counts.get(statuses[i + 1], (None, None))[1]} for i in range(0, len(statuses) - 1, 2) if statuses[i]]
    return {'final': final, 'changes': changes[:500]}

SNAPSHOT_REF = r'[0-9a-f]{40}|refs/forks/rt[pf]-[a-f0-9]{32}/[A-Za-z0-9_-]{1,40}'

def snapshot_read(project):
    """Read-only views of a project's snapshot history, for the Playground:
    stdin {op: list|show|diff, commit, to?, path?}. Never writes."""
    data = json.loads(sys.stdin.buffer.read(8192))
    op, commit = data.get('op'), data.get('commit', '')
    if op not in ('list', 'show', 'diff') or not re.fullmatch(SNAPSHOT_REF, commit) \
            or (op == 'diff' and not re.fullmatch(SNAPSHOT_REF, data.get('to', ''))):
        raise ValueError('Invalid snapshot request')
    path = safe_path(data['path'])[len('/workspace/'):] if data.get('path') else None
    git = ['git', '--git-dir='+SNAPSHOTS]
    if op == 'list':
        names = as_node(project, *git, 'ls-tree', '-r', '-z', '--name-only', commit).decode().split('\0')
        print(json.dumps({'files': [name for name in names if name][:20000]}))
    elif op == 'show':
        if not path:
            raise ValueError('A path is required')
        result = subprocess.run(['docker', 'exec', '-u', '1000', project, *git, 'show', commit+':'+path], capture_output=True)
        if result.returncode != 0:
            print(json.dumps({'missing': True}))
            return
        content = result.stdout
        binary = b'\0' in content[:8000]
        print(json.dumps({'binary': binary, 'size': len(content), 'truncated': len(content) > 1_000_000,
                          'text': None if binary else content[:1_000_000].decode('utf-8', 'replace')}))
    else:
        text = as_node(project, *git, 'diff', '--no-renames', '--no-color', commit, data['to'], *(['--', path] if path else [])).decode('utf-8', 'replace')
        print(json.dumps({'diff': text[:500_000], 'truncated': len(text) > 500_000}))

def read_snapshot(project, running):
    """snapshot_read for a project in whatever state it was found.

    The snapshot history lives inside the sandbox, so reading it needs the
    container up. A stopped one is started for the read and stopped again
    after: looking at an old run's diff must not need its owner to start the
    sandbox first, and must not leave it running behind their back either
    (no agent runs in between, so nothing is recorded or changed). A failed
    read leaves as one plain sentence, not a traceback: the line reaches a
    dashboard, whose reader cannot act on a raw docker command."""
    try:
        if running:
            return snapshot_read(project)
        run('docker', 'start', project, stdout=subprocess.DEVNULL)
        try:
            return snapshot_read(project)
        finally:
            try:
                run('docker', 'stop', '-t', '10', project, stdout=subprocess.DEVNULL)
            except subprocess.CalledProcessError:
                pass  # left running; the read's own outcome is what matters
    except subprocess.CalledProcessError:
        raise SystemExit("RayTrace: this sandbox's snapshot history could not be read.") from None

def create(sid, archive=None, limits=None, expect_release=None, env_volume=False, seed_env_dir=None):
    """A new project sandbox, optionally importing a staged import archive into
    /workspace. When `env_volume=True` (or `seed_env_dir` is given), mounts a
    third `<sid>-env` volume at `/opt/env` and seeds it via reflink when given.

    With `expect_release`, the sandbox is made only from that active release
    (core/release.py): the release lock is held, shared, from the check until
    the container exists, so an activation cannot switch releases in between,
    and the container is made from that release's image."""
    if not re.fullmatch(PROJECT_ID, sid):
        raise ValueError('Invalid sandbox ID')
    if archive is not None:
        if not archive or not re.fullmatch(r'/tmp/rtp-[a-f0-9]{32}\.tar\.gz', archive):
            raise ValueError('Expected staged import archive')
        validate_archive(archive)
    preflight()
    if expect_release is None:
        cid = create_container(sid, ['--label', LABEL+'='+sid], limits, env_volume=env_volume, seed_env_dir=seed_env_dir)
        return finish_create(sid, archive, cid)
    with release.lock(shared=True):
        active = release.active()
        if not active or active.get('id') != expect_release:
            raise SystemExit(f'RayTrace: this host runs release {(active or {}).get("id") or "none"}, '
                             f'not {expect_release}; no sandbox was created.')
        cid = create_container(sid, ['--label', LABEL+'='+sid, '--label', release.LABEL+'='+expect_release],
                               limits, active['image'], env_volume=env_volume, seed_env_dir=seed_env_dir)
    return finish_create(sid, archive, cid)

def finish_create(sid, archive, cid):
    if archive is not None:
        import_archive(cid, archive)
    remember(sid)
    return cid


def _copy_entry_reflink(src, dst):
    """Copies one file or directory tree from `src` to `dst` using XFS reflink when supported."""
    res = subprocess.run(['cp', '-a', '--reflink=auto', str(src), str(dst)],
                         capture_output=True, text=True, timeout=600)
    if res.returncode != 0 and ('--reflink' in (res.stderr or '') or 'illegal option' in (res.stderr or '')):
        res = subprocess.run(['cp', '-a', str(src), str(dst)],
                             capture_output=True, text=True, timeout=600)
    if res.returncode != 0:
        raise RuntimeError(f'reflink copy failed: {(res.stderr or res.stdout).strip()[-240:]}')


def _remove_path(path):
    p = Path(path)
    if p.is_symlink() or not p.is_dir():
        p.unlink(missing_ok=True)
    else:
        shutil.rmtree(p, ignore_errors=True)


def sync_delta_dir(src_dir, dst_dir):
    """Fast stdlib `os.scandir` reconciler: makes `dst_dir` match `src_dir` exactly.
    Handles deletions, type swaps, symlink target updates, and file edits including
    same-tick mtime modifications (by comparing size, mtime_ns, ctime_ns, mode, uid, gid),
    using `cp -a --reflink=auto` for any missing or modified regular files."""
    src_root = Path(src_dir)
    dst_root = Path(dst_dir)
    dst_root.mkdir(parents=True, exist_ok=True)

    src_entries = {e.name: e for e in os.scandir(src_root)}
    dst_entries = {e.name: e for e in os.scandir(dst_root)}

    # 1. Remove entries deleted from src
    for name, de in dst_entries.items():
        if name not in src_entries:
            _remove_path(de.path)

    # 2. Reconcile remaining / added entries
    for name, se in src_entries.items():
        dst_path = dst_root / name
        s_st = se.stat(follow_symlinks=False)
        s_mode = s_st.st_mode
        de = dst_entries.get(name)
        d_st = de.stat(follow_symlinks=False) if de is not None else None

        if stat.S_ISLNK(s_mode):
            target = os.readlink(se.path)
            if d_st is None or not stat.S_ISLNK(d_st.st_mode) or os.readlink(dst_path) != target:
                if d_st is not None:
                    _remove_path(dst_path)
                os.symlink(target, dst_path)
                try:
                    os.lchown(dst_path, s_st.st_uid, s_st.st_gid)
                except (PermissionError, OSError):
                    pass
            continue

        if stat.S_ISDIR(s_mode):
            if d_st is not None and not stat.S_ISDIR(d_st.st_mode):
                _remove_path(dst_path)
                d_st = None
            if d_st is None:
                dst_path.mkdir(parents=True, exist_ok=True)
            sync_delta_dir(se.path, dst_path)
            try:
                os.chown(dst_path, s_st.st_uid, s_st.st_gid)
            except (PermissionError, OSError):
                pass
            try:
                os.chmod(dst_path, stat.S_IMODE(s_mode))
                os.utime(dst_path, ns=(s_st.st_atime_ns, s_st.st_mtime_ns))
            except OSError:
                pass
            continue

        if stat.S_ISREG(s_mode):
            unchanged = (
                d_st is not None
                and stat.S_ISREG(d_st.st_mode)
                and d_st.st_size == s_st.st_size
                and d_st.st_mtime_ns == s_st.st_mtime_ns
                and d_st.st_ctime_ns >= s_st.st_ctime_ns
                and stat.S_IMODE(d_st.st_mode) == stat.S_IMODE(s_mode)
                and d_st.st_uid == s_st.st_uid
                and d_st.st_gid == s_st.st_gid
            )
            if not unchanged:
                if d_st is not None:
                    _remove_path(dst_path)
                _copy_entry_reflink(se.path, dst_path)
            continue

        # Special files (FIFOs, etc.): replace cleanly if missing
        if d_st is None:
            _copy_entry_reflink(se.path, dst_path)


def two_pass_sync_dir(src_dir, dst_dir, pause_fn=None, unpause_fn=None):
    """Two-pass XFS reflink directory sync to minimize Parent pause duration:
      Pass 1 (unpaused): warm reflink copy of `src_dir` -> `dst_dir`.
      Pass 2 (paused):   delta reconciliation (additions, edits, deletions)."""
    src_root = Path(src_dir)
    dst_root = Path(dst_dir)
    dst_root.mkdir(parents=True, exist_ok=True)
    if pause_fn is None:
        if any(src_root.iterdir()):
            _copy_entry_reflink(f'{src_root}/.', dst_root)
        return
    # Pass 1 while parent runs (best-effort warm copy; transient races fixed in Pass 2).
    if any(src_root.iterdir()):
        subprocess.run(['cp', '-a', '--reflink=auto', f'{src_root}/.', str(dst_root)],
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=600)
    # Pass 2 while parent is paused: exact point-in-time delta sync.
    pause_fn()
    try:
        sync_delta_dir(src_root, dst_root)
    finally:
        if unpause_fn is not None:
            unpause_fn()


def _volume_mount_optional(vol_name):
    res = subprocess.run(['docker', 'volume', 'inspect', '-f', '{{.Mountpoint}}', vol_name],
                         capture_output=True, text=True, timeout=20)
    return res.stdout.strip() if res.returncode == 0 and res.stdout.strip() else None


def _read_stored_guardrails(sid):
    """Reads stored guardrails for `sid` if present, else None."""
    stored = GUARDRAILS / (sid + '.json')
    if not stored.exists():
        return None
    try:
        data = json.loads(stored.read_text())
        if isinstance(data, dict):
            return {
                'restricted': list(data.get('restricted') or []),
                'watched': list(data.get('watched') or []),
                'blocked': list(data.get('blocked') or []),
            }
    except (OSError, ValueError):
        pass
    return None


def _apply_branch_auth_policy(data, policy):
    """Evaluates `branch_auth_policy(data)` for CLI `branch` requests.
    Returns `(auth_mode, copy_sandbox_token)`."""
    auth_mode = data.get('auth_mode', 'fresh')
    if auth_mode not in ('fresh', 'owner_session'):
        raise ValueError('auth_mode must be "fresh" or "owner_session"')
    copy_sandbox_token = bool(data.get('copy_sandbox_token', False))
    if policy is None:
        return auth_mode, copy_sandbox_token
    decision = policy(data)
    if isinstance(decision, dict):
        next_mode = decision.get('auth_mode', 'fresh')
        if next_mode not in ('fresh', 'owner_session'):
            raise ValueError('Invalid auth_mode from branch_auth_policy')
        return next_mode, bool(decision.get('copy_sandbox_token', False))
    if not decision:
        return 'fresh', False
    return auth_mode, copy_sandbox_token


def branch(parent_sid, child_sid, *, limits=None, expect_release=None,
           workspace_mode='live', inherit_env=True,
           auth_mode='fresh', copy_sandbox_token=False,
           commit=None, session=None, transcript=None,
           files=None, delete=None, hook=None,
           guardrails_data=None, start_child=None):
    """Unified Child Sandbox creation from `parent_sid` -> `child_sid` (`CORE_API = 2`).

    Supports both interactive children (`rtp-*`, labelled `io.raytace.parent`) and
    Playground replays (`rtf-*`, labelled `io.raytace.fork-of`):
      - `workspace_mode`:
          - `'live'`: two-pass reflink clone of `<parent>-workspace` -> `<child>-workspace`.
          - `'snapshot'`: extracts `commit` from parent's `snapshots.git` into `<child>-workspace`.
          - `'empty'`: empty `/workspace` (does not inherit workspace guardrails).
      - `inherit_env`: reflink clones `<parent>-env` -> `<child>-env` when present.
      - `auth_mode`: `'fresh'` (empty `/home/node`) or `'owner_session'` (copies ONLY `AUTH_ALLOWLIST`).
      - `copy_sandbox_token`: separate internal opt-in copying `.raytace/sandbox-token` for Playground attribution.
      - Optional `transcript` (+ `session`), `files`, `delete`, `hook`, and `guardrails_data`.
      - Carries over parent guardrails (`restricted`, `watched`, `blocked`) whenever `workspace_mode != 'empty'`,
        applied AFTER host-supplied `files`/`delete` overrides.
    Returns `{container_id, parent_id, child_id, has_env, auth_files, pause_ms}`."""
    if not re.fullmatch(SANDBOX_ID, parent_sid) or not re.fullmatch(SANDBOX_ID, child_sid):
        raise ValueError('Invalid sandbox ID')
    if parent_sid == child_sid:
        raise ValueError('Child sandbox ID must differ from parent')
    if workspace_mode not in ('live', 'snapshot', 'empty'):
        raise ValueError('workspace_mode must be "live", "snapshot", or "empty"')
    if auth_mode not in ('fresh', 'owner_session'):
        raise ValueError('auth_mode must be "fresh" or "owner_session"')
    if workspace_mode == 'snapshot':
        if not isinstance(commit, str) or not re.fullmatch(r'[0-9a-f]{40}', commit):
            raise ValueError('snapshot workspace_mode requires a 40-char hex commit')
    if transcript is not None:
        if not isinstance(transcript, str) or not isinstance(session, str) \
                or not re.fullmatch(r'[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}', session):
            raise ValueError('transcript requires a valid session UUID')
    if files is not None:
        if not isinstance(files, dict):
            raise ValueError('files must be a mapping of path -> text')
        for path, text in files.items():
            safe_path(path)
            if not isinstance(text, str):
                raise ValueError('file contents must be text')
    if delete is not None:
        if not isinstance(delete, list) or len(delete) > 200:
            raise ValueError('delete must be a list of up to 200 paths')
        for path in delete:
            safe_path(path)
    hook_bytes = None
    if hook is not None:
        hook_bytes = hook.encode('utf-8') if isinstance(hook, str) else hook
        if not isinstance(hook_bytes, (bytes, bytearray)) or not 0 < len(hook_bytes) <= 262144:
            raise ValueError('Expected the hook script')

    parent_state = inspect(parent_sid)
    parent_running = bool(parent_state.get('State', {}).get('Running'))
    parent_ws = _volume_mount_optional(f'{parent_sid}-workspace') if workspace_mode == 'live' else None
    parent_env = _volume_mount_optional(f'{parent_sid}-env') if inherit_env else None
    use_env = bool(parent_env)
    preflight()

    is_fork = bool(re.fullmatch(FORK_ID, child_sid))
    relation_label = (FORK_OF if is_fork else PARENT) + '=' + parent_sid
    base_labels = ['--label', LABEL + '=' + child_sid, '--label', relation_label]

    if expect_release is None:
        cid = create_container(child_sid, base_labels, limits,
                               image_name=image_of(parent_sid), env_volume=use_env)
    else:
        with release.lock(shared=True):
            active = release.active()
            if not active or active.get('id') != expect_release:
                raise SystemExit(f'RayTrace: this host runs release {(active or {}).get("id") or "none"}, '
                                 f'not {expect_release}; no sandbox was created.')
            cid = create_container(child_sid, [*base_labels, '--label', release.LABEL + '=' + expect_release],
                                   limits, active['image'], env_volume=use_env)

    child_ws = _volume_mount_optional(f'{child_sid}-workspace')
    child_env = _volume_mount_optional(f'{child_sid}-env') if use_env else None

    pairs = []
    if workspace_mode == 'live' and parent_ws and child_ws:
        pairs.append((parent_ws, child_ws))
    if use_env and parent_env and child_env:
        pairs.append((parent_env, child_env))

    pause_ms = 0
    if pairs:
        if not parent_running:
            for src, dst in pairs:
                if any(Path(src).iterdir()):
                    _copy_entry_reflink(f'{src}/.', dst)
        else:
            # Pass 1 (unpaused) for all pairs, then one single brief pause for Pass 2.
            for src, dst in pairs:
                if any(Path(src).iterdir()):
                    subprocess.run(['cp', '-a', '--reflink=auto', f'{src}/.', str(dst)],
                                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=600)
            t_pause = time.monotonic()
            run('docker', 'pause', parent_sid, stdout=subprocess.DEVNULL)
            try:
                for src, dst in pairs:
                    sync_delta_dir(src, dst)
            finally:
                subprocess.run(['docker', 'unpause', parent_sid],
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=30)
            pause_ms = int((time.monotonic() - t_pause) * 1000)

    # Copy allowlisted auth files and/or internal sandbox token separately.
    wanted_home = []
    if auth_mode == 'owner_session':
        wanted_home.extend(AUTH_ALLOWLIST)
    if copy_sandbox_token:
        wanted_home.append(SANDBOX_TOKEN_FILE)
    auth_copied = []
    if wanted_home:
        parent_home = _volume_mount_optional(f'{parent_sid}-home')
        child_home = _volume_mount_optional(f'{child_sid}-home')
        if parent_home and child_home:
            copied = _copy_home_allowlist(parent_home, child_home, wanted_home)
            auth_copied = [p for p in copied if p in AUTH_ALLOWLIST]

    needs_running = (workspace_mode == 'snapshot') or (transcript is not None) or bool(files) or bool(delete) or (hook_bytes is not None)
    want_started = needs_running if start_child is None else bool(start_child)
    child_running = False

    if needs_running:
        run('docker', 'start', child_sid, stdout=subprocess.DEVNULL)
        child_running = True
        remember(child_sid)

    if workspace_mode == 'snapshot':
        start_container(parent_sid)
        archive = as_node(parent_sid, 'git', '--git-dir=' + SNAPSHOTS, 'archive', '--format=tar', commit)
        as_node(child_sid, 'tar', '-x', '-C', '/workspace', data=archive)

    if transcript is not None:
        as_node(child_sid, 'sh', '-c', 'mkdir -p "$(dirname "$1")" && cat > "$1"', 'sh',
                '/home/node/.claude/projects/-workspace/' + session + '.jsonl', data=transcript.encode('utf-8'))

    # User-supplied overrides are applied BEFORE guardrails so counterfactual edits to
    # restricted files still work while the agent cannot mutate them during execution.
    for path, text in (files or {}).items():
        as_node(child_sid, 'sh', '-c', 'mkdir -p "$(dirname "$1")" && cat > "$1"', 'sh',
                safe_path(path), data=text.encode('utf-8'))
    for path in (delete or [])[:200]:
        as_node(child_sid, 'rm', '-rf', '--', safe_path(path))

    if hook_bytes is not None:
        enable_claude(child_sid, bytes(hook_bytes))

    # Carry over parent guardrails (restricted, watched, blocked) when inheriting workspace.
    if workspace_mode in ('live', 'snapshot'):
        inherited_guardrails = guardrails_data if guardrails_data is not None else _read_stored_guardrails(parent_sid)
        if inherited_guardrails and (
            inherited_guardrails.get('restricted')
            or inherited_guardrails.get('watched')
            or inherited_guardrails.get('blocked')
        ):
            restricted = list(inherited_guardrails.get('restricted') or [])
            watched = list(inherited_guardrails.get('watched') or [])
            blocked = list(inherited_guardrails.get('blocked') or [])
            if child_running:
                if restricted:
                    # Stop briefly so restricted files get OS-level immutable lock before the agent runs.
                    run('docker', 'stop', '-t', '3', child_sid, stdout=subprocess.DEVNULL)
                    guardrails(child_sid, inspect(child_sid), restricted=restricted, watched=watched, blocked=blocked)
                    if want_started:
                        start(child_sid)
                    else:
                        child_running = False
                else:
                    guardrails(child_sid, inspect(child_sid), restricted=restricted, watched=watched, blocked=blocked)
            else:
                guardrails(child_sid, inspect(child_sid), restricted=restricted, watched=watched, blocked=blocked)

    if want_started and not child_running:
        start(child_sid)
    elif not want_started and child_running:
        run('docker', 'stop', '-t', '3', child_sid, stdout=subprocess.DEVNULL)
    else:
        remember(child_sid)

    return {
        'container_id': cid,
        'parent_id': parent_sid,
        'child_id': child_sid,
        'has_env': use_env,
        'auth_files': auth_copied,
        'pause_ms': pause_ms,
    }

def import_archive(cid, archive):
    """The project files of a validated import archive into /workspace, owned by the agent user."""
    # docker cp -a honors the deliberately normalized uid/gid in this tar.
    with tarfile.open(archive, 'r:gz') as source:
        with io.BytesIO() as buffer:
            with tarfile.open(fileobj=buffer, mode='w') as dest:
                made = set()
                for item in source:
                    # The upload holds files only. Without its folders named here, docker
                    # would make them root's, and the agent could add nothing inside them.
                    for parent in reversed(PurePosixPath(item.name).parents[:-1]):
                        if str(parent) not in made:
                            made.add(str(parent))
                            folder = tarfile.TarInfo(str(parent))
                            folder.type, folder.mode = tarfile.DIRTYPE, 0o755
                            folder.uid = folder.gid = 1000
                            folder.uname = folder.gname = 'node'
                            folder.mtime = item.mtime
                            dest.addfile(folder)
                    item.uid = item.gid = 1000
                    item.uname = item.gname = 'node'
                    item.mode = 0o755 if item.mode & 0o111 else 0o644
                    # Names, sizes and modes only: no extended attributes or other pax records.
                    item.pax_headers = {}
                    dest.addfile(item, source.extractfile(item))
            run('docker', 'cp', '-a', '-', cid+':/workspace', input=buffer.getvalue())

RUNTIME_DB = '/var/lib/raytace/runtime.db'

def evidence(container, forget=False):
    """What the collector recorded for one sandbox's container: its process
    events and the fact engine's file and network facts. Printed as JSON lines,
    or with `forget` deleted, for when its owner destroys it with its logs.
    Called once the sandbox is stopped: its last events (its exit, the
    connection closing) come just after, and the collector commits every
    quarter second, so they are waited for."""
    import sqlite3
    time.sleep(1.5)
    if not Path(RUNTIME_DB).exists():
        return
    with sqlite3.connect(RUNTIME_DB, timeout=30) as db:
        tables = {name for (name,) in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if 'capture_streams' in tables:
            if forget:
                db.execute('DELETE FROM capture_streams WHERE container_id=?', (container,))
            else:
                for row in db.execute('SELECT id,collector_id,started_ms,ended_ms,heartbeat_ms,dropped,errors,capabilities_json FROM capture_streams WHERE container_id=?', (container,)):
                    names=('id','collector_id','started_ms','ended_ms','heartbeat_ms','dropped','errors','capabilities')
                    body=dict(zip(names,row)); body['capabilities']=json.loads(body['capabilities'])
                    print(json.dumps({'table':'capture_streams','body':body}))
        for table, columns in (('runtime_events', 'kind, received_ms, body'), ('facts', 'kind, at_ns, received_ms, body')):
            if table not in tables:
                continue
            if forget:
                db.execute(f'DELETE FROM {table} WHERE container_id = ?', (container,))
                continue
            names = [column.strip() for column in columns.split(',')]
            for row in db.execute(f'SELECT {columns} FROM {table} WHERE container_id = ? ORDER BY id', (container,)):
                record = dict(zip(names, row))
                record['body'] = json.loads(record['body'])
                print(json.dumps({'table': table, **record}))

# What the dashboard calls each kind of fact, and how many of each it is shown.
FACT_KINDS = {'file': 'files', 'network': 'network', 'dns': 'lookups', 'package': 'packages', 'identity': 'identity', 'summary': 'bulk'}
FACT_LIMITS = {'file': 500, 'network': 500, 'dns': 300, 'package': 100, 'identity': 100, 'summary': 100}

def activity(container, since_ms=0, until_ms=0):
    """What the fact engine saw one sandbox do, newest first, by kind -- the
    shape RayTrace's hosted dashboard reads -- each list capped, with `more`
    naming the kinds that were. since/until (epoch ms) scope it to one prompt."""
    import sqlite3
    found, more = {name: [] for name in FACT_KINDS.values()}, []
    if not Path(RUNTIME_DB).exists():
        return {**found, 'more': more}
    where, args = ['container_id = ?', 'kind = ?'], [container]
    if since_ms:
        where.append('CAST(at_ns AS INTEGER) >= ?'); args.append(since_ms * 1_000_000)
    if until_ms:
        where.append('CAST(at_ns AS INTEGER) <= ?'); args.append(until_ms * 1_000_000)
    with sqlite3.connect(f'file:{RUNTIME_DB}?mode=ro', uri=True, timeout=30) as db:
        if not db.execute("SELECT 1 FROM sqlite_master WHERE name = 'facts'").fetchone():
            return {**found, 'more': more}
        for kind, name in FACT_KINDS.items():
            limit = FACT_LIMITS[kind]
            rows = db.execute('SELECT fact_id, at_ns, body FROM facts WHERE ' + ' AND '.join(where) + ' ORDER BY id DESC LIMIT ?',
                              (args[0], kind, *args[1:], limit + 1)).fetchall()
            for fact_id, at_ns, body in rows[:limit]:
                fact = json.loads(body)
                last = fact.get('last_ns') or at_ns
                try:
                    at = int(last) / 1e9
                except (TypeError, ValueError):
                    at = None
                found[name].append({**fact, 'id': fact_id, 'at': at})
            if len(rows) > limit:
                more.append(name)
    return {**found, 'more': more}

def write_home_files(sid, files):
    """Files into the sandbox user's home, each (folder, name, bytes), the
    folders 0700 and the files 0600, owned by the agent user."""
    with io.BytesIO() as buffer:
        with tarfile.open(fileobj=buffer, mode='w') as archive:
            for folder, name, content in files:
                if not re.fullmatch(r'\.?[A-Za-z0-9_-]{1,40}', folder) or not re.fullmatch(r'[A-Za-z0-9_.-]{1,60}', name):
                    raise ValueError('Invalid home file')
                directory = tarfile.TarInfo(folder); directory.type = tarfile.DIRTYPE
                directory.uid = directory.gid = 1000; directory.mode = 0o700
                archive.addfile(directory)
                entry = tarfile.TarInfo(folder+'/'+name); entry.uid = entry.gid = 1000
                entry.mode = 0o600; entry.size = len(content)
                archive.addfile(entry, io.BytesIO(content))
        run('docker', 'cp', '-a', '-', sid+':/home/node', input=buffer.getvalue())

TOKEN = re.compile(r'[A-Za-z0-9_-]{40,100}')

def set_token(sid, token):
    """The token the sandbox's Claude Code hook (claude-hook.mjs) sends its
    transcript with, to whatever bridge the host names (network.py)."""
    if not TOKEN.fullmatch(token):
        raise ValueError('Invalid sandbox token')
    write_home_files(sid, [('.raytace', 'sandbox-token', token.encode())])

def enable_claude(sid, hook):
    """Installs the hook now and keeps the host's copy, which every start puts back."""
    install_claude_hooks(sid, hook)
    HOOKS.mkdir(parents=True, exist_ok=True, mode=0o700)
    (HOOKS / (sid+'.mjs')).write_bytes(hook)

def start(sid):
    """Starts a project sandbox so that it is recorded: the host's recorder and
    resolver up, the collector reconnected (a sandbox that predates it is
    restarted), restricted files locked, the hook and its lists put back, and
    the engine told which container it is. Starting a running one is safe."""
    state = inspect(sid)
    preflight()
    if predates_collector(state):
        # Files and sign-in are on volumes; only running processes end.
        print('RayTrace: the evidence collector restarted since this sandbox started; '
              'restarting the sandbox so its commands are recorded again.', file=sys.stderr)
        run('docker', 'stop', '-t', '10', sid, stdout=subprocess.DEVNULL)
        state = inspect(sid)
    restricts = (GUARDRAILS / (sid+'.json')).exists()
    if not state['State']['Running']:
        # Stopped is when restricted files are locked (see guardrails()).
        if restricts:
            guardrails(sid, state)
        run('docker', 'start', sid, stdout=subprocess.DEVNULL)
    # Outside its volumes a sandbox's files last until it restarts, so the
    # hook is put back every time, from the host's copy.
    hook = HOOKS / (sid+'.mjs')
    if hook.exists():
        install_claude_hooks(sid, hook.read_bytes())
    # The hook's list of restricted files goes the same way.
    if restricts:
        guardrails(sid, inspect(sid))
    remember(sid)

def shell(sid, agent=None, env_file=None):
    """An interactive shell in a started sandbox (start() first); with `agent`,
    that agent first, without approval prompts. With `env_file`, passes that
    host file to `docker exec --env-file` for this session only. Returns the
    shell's exit code. Exiting never stops or removes the sandbox."""
    relay_port = '18798' if agent == 'agy' else '18797'
    line = (
        'if [ -f /home/node/.raytace-codex/config.toml ]; then export CODEX_HOME=/home/node/.raytace-codex; fi; '
        'if [ -f /etc/gemini-cli/settings.json ]; then export GEMINI_CLI_SYSTEM_SETTINGS_PATH=/etc/gemini-cli/settings.json; fi; '
        'export AGY_CLI_DISABLE_AUTO_UPDATE=true; '
        'if [ -z "${GEMINI_API_KEY:-}" ]; then '
        'if [ -n "${AGY_API_KEY:-}" ]; then export GEMINI_API_KEY="$AGY_API_KEY"; '
        'elif [ -n "${ANTIGRAVITY_API_KEY:-}" ]; then export GEMINI_API_KEY="$ANTIGRAVITY_API_KEY"; fi; '
        'fi; '
        'if [ -f /opt/raytace-agy/sync-settings.mjs ]; then node /opt/raytace-agy/sync-settings.mjs >/dev/null 2>&1 || true; fi; '
        'if [ -z "${RAYTRACE_MODEL:-}" ] && [ -f /home/node/.raytace/sandbox-token ]; then '
        'if [ -f /opt/raytace-gemini/relay.mjs ]; then node /opt/raytace-gemini/relay.mjs >/dev/null 2>&1 & fi; '
        'if [ -f /opt/raytace-agy/relay.mjs ]; then node /opt/raytace-agy/relay.mjs >/dev/null 2>&1 & fi; '
        f'export GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:{relay_port}; '
        f'export GEMINI_API_BASE=http://127.0.0.1:{relay_port}; '
        'fi; '
    )
    if agent:
        name, command = AGENTS[agent]
        line += f'cd /workspace 2>/dev/null; if command -v {agent} >/dev/null; then {command}; else echo "{name} is not installed in this sandbox."; fi; '
    env_args = ['--env-file', str(env_file)] if env_file else []
    return subprocess.run(['docker', 'exec', '-it', *env_args, sid, '/bin/bash', '-c', line+'exec /bin/bash'], check=False).returncode

def stop(sid):
    inspect(sid)
    run('docker', 'stop', '-t', '10', sid)

# Called with the sandbox id by delete(), after its container is gone: a host
# layer adds its own per-sandbox state here (register_delete_cleanup).
DELETE_CLEANUP = []

def register_delete_cleanup(function):
    DELETE_CLEANUP.append(function)
    return function

def delete(sid, forget_evidence=False):
    """Deletes a stopped project sandbox: its container, its two volumes (only
    ones labelled as its own), the host's copies of its hook and lists, and
    with `forget_evidence` what the collector recorded of it."""
    state = inspect(sid)
    if state['State']['Running']:
        raise ValueError('Stop the sandbox before deleting it')
    run('docker', 'rm', sid)
    if forget_evidence:
        evidence(state['Id'], forget=True)
    (CONTAINERS / (state['Id']+'.json')).unlink(missing_ok=True)
    (HOOKS / (sid+'.mjs')).unlink(missing_ok=True)
    # An immutable file cannot be removed with its volume; chattr -R follows no links.
    if (GUARDRAILS / (sid+'.json')).exists():
        root = subprocess.run(['docker', 'volume', 'inspect', '-f', '{{.Mountpoint}}', sid+'-workspace'], capture_output=True, text=True)
        if root.returncode == 0:
            subprocess.run(['chattr', '-R', '-f', '-i', root.stdout.strip()], stderr=subprocess.DEVNULL)
        (GUARDRAILS / (sid+'.json')).unlink(missing_ok=True)
    for cleanup in DELETE_CLEANUP:
        cleanup(sid)
    for suffix in ('workspace', 'home', 'env'):
        volume = sid+'-'+suffix
        result = subprocess.run(['docker', 'volume', 'inspect', volume], capture_output=True, text=True)
        if result.returncode == 0:
            item = json.loads(result.stdout)[0]
            if item.get('Labels', {}).get(LABEL) != sid:
                raise ValueError('Unexpected volume ownership; volume retained')
            run('docker', 'volume', 'rm', volume)

def listing():
    """Every managed container on this host."""
    ids = subprocess.check_output(['docker', 'ps', '-aq', '--filter', 'label='+LABEL], text=True).split()
    result = []
    for cid in ids:
        d = json.loads(subprocess.check_output(['docker', 'inspect', '--size', cid]))[0]
        labels = d['Config'].get('Labels', {})
        mounts = d.get('Mounts') or []
        result.append({'id': d['Name'].lstrip('/'), 'container_id': d['Id'],
            'status': d['State']['Status'], 'created': d['Created'],
            'persistent_volumes': labels.get('io.raytace.storage') == 'volumes-v1',
            'has_env': any(m.get('Destination') == '/opt/env' for m in mounts),
            'size_bytes': d.get('SizeRw', 0), 'fork_of': labels.get(FORK_OF),
            'parent': labels.get(PARENT),
            'release': labels.get(release.LABEL), 'image': d['Config'].get('Image')})
    return result

def set_guardrails(sid, state, sent):
    """set-guardrails' request checked: {restricted, watched?, blocked?}, the whole lists each time."""
    lists = {}
    for key, cap in (('restricted', 20000), ('watched', 2000)):
        if key == 'watched' and key not in sent:
            lists[key] = None  # an older caller: keep the list the host has
            continue
        if not isinstance(sent.get(key), list) or len(sent[key]) > cap:
            raise ValueError('Invalid '+key+' list')
        lists[key] = [safe_path(path)[len('/workspace/'):] for path in sent[key]]
    # blocked?: program names. Absent (an older caller, or a change to files only): keep the host's.
    blocked = sent.get('blocked')
    if blocked is not None and not (isinstance(blocked, list) and len(blocked) <= 200 and all(
            isinstance(name, str) and re.fullmatch(r'[A-Za-z0-9._+-]{1,64}', name) and name not in ('.', '..') for name in blocked)):
        raise ValueError('Invalid blocked list')
    return guardrails(sid, state, lists['restricted'], lists['watched'], blocked)

ACTIONS = ['create', 'branch', 'exec', 'collect-snapshots', 'list', 'start', 'shell', 'stop', 'delete',
           'set-token', 'enable-claude', 'evidence', 'activity', 'snapshot',
           'set-guardrails', 'guardrails', 'version']

def version_payload():
    """What this host actually runs: the core, and the active release when there is one."""
    from core import CORE_API, EVIDENCE_SCHEMA, version
    return {'core': version(), 'core_api': CORE_API, 'evidence_schema': EVIDENCE_SCHEMA,
            'release': release.active(), 'image': image()}

def main(extra_actions=None, branch_auth_policy=None, argv=None):
    """The host command line: `projects.py <action> [id] ...`.

    `extra_actions` maps further action names to functions(opts, state), for a
    host layer that adds its own (state is the sandbox's inspect(), or None for
    an action without an id). `branch_auth_policy` is an optional callback
    `fn(request_dict)` governing `auth_mode` / `copy_sandbox_token` on `branch`."""
    extra_actions = extra_actions or {}
    parser = argparse.ArgumentParser()
    parser.add_argument('action', choices=ACTIONS + sorted(extra_actions))
    parser.add_argument('id', nargs='?')
    parser.add_argument('--archive')
    parser.add_argument('--confirm')
    parser.add_argument('--release', help='create/branch: only from this active release (core/release.py)')
    parser.add_argument('--since', type=int, default=0, help='activity: from this epoch ms')
    parser.add_argument('--until', type=int, default=0, help='activity: up to this epoch ms')
    parser.add_argument('--forget-evidence', action='store_true', help='delete: also delete what the collector recorded for it')
    parser.add_argument('--agent', choices=sorted(AGENTS), help='shell: start this agent first, without approval prompts; its exit leaves the shell')
    opts = parser.parse_args(argv)
    if opts.action in extra_actions and not opts.id:
        return extra_actions[opts.action](opts, None)
    if opts.action == 'list':
        return print(json.dumps(listing()))
    if opts.action == 'version':
        return print(json.dumps(version_payload()))
    if opts.action == 'create':
        if not opts.id or not re.fullmatch(PROJECT_ID, opts.id):
            parser.error('Invalid sandbox ID')
        if opts.release is not None and not re.fullmatch(release.ID, opts.release):
            parser.error('Invalid release id')
        # Over SSH the archive arrives on stdin; staged where a copied one would be.
        staged = opts.archive == '-'
        if staged:
            opts.archive = stage_archive(opts.id)
        try:
            return print(create(opts.id, opts.archive, expect_release=opts.release))
        finally:
            if staged:
                Path(opts.archive).unlink(missing_ok=True)
    if opts.action == 'branch':
        if not opts.id or not re.fullmatch(SANDBOX_ID, opts.id):
            parser.error('Invalid sandbox ID')
        if opts.release is not None and not re.fullmatch(release.ID, opts.release):
            parser.error('Invalid release id')
        data = json.loads(sys.stdin.buffer.read(40 * 1024 * 1024))
        auth_mode, copy_sandbox_token = _apply_branch_auth_policy(data, branch_auth_policy)
        result = branch(
            data['parent'], opts.id,
            expect_release=opts.release,
            workspace_mode=data.get('workspace_mode', 'live'),
            inherit_env=bool(data.get('inherit_env', True)),
            auth_mode=auth_mode,
            copy_sandbox_token=copy_sandbox_token,
            commit=data.get('commit'),
            session=data.get('session'),
            transcript=data.get('transcript'),
            files=data.get('files'),
            delete=data.get('delete'),
            hook=data.get('hook'),
            guardrails_data=data.get('guardrails'),
            start_child=data.get('start'),
        )
        return print(json.dumps(result))
    if not opts.id or not re.fullmatch(SANDBOX_ID, opts.id):
        parser.error('Invalid sandbox ID')
    state = inspect(opts.id)
    if opts.action in extra_actions:
        return extra_actions[opts.action](opts, state)
    if opts.action == 'exec':
        data = json.loads(sys.stdin.buffer.read(65536))
        outcome = exec_in_sandbox(opts.id, data)
        if data.get('mode', 'stream') == 'stream':
            sys.exit(outcome)
        return print(json.dumps(outcome))
    if opts.action == 'collect-snapshots':
        data = json.loads(sys.stdin.buffer.read(4096))
        return print(json.dumps(collect_snapshots(opts.id, data['original'], parent_sid=data.get('parent'))))
    if opts.action == 'evidence':
        return evidence(state['Id'])
    if opts.action == 'activity':
        return print(json.dumps(activity(state['Id'], opts.since, opts.until)))
    if opts.action == 'snapshot':
        return read_snapshot(opts.id, state['State']['Running'])
    if opts.action == 'set-guardrails':
        return print(json.dumps(set_guardrails(opts.id, state, json.loads(sys.stdin.buffer.read(4 * 1024 * 1024)))))
    if opts.action == 'guardrails':
        return print(json.dumps(guardrails(opts.id, state)))
    if opts.action == 'set-token':
        set_token(opts.id, sys.stdin.buffer.read(201).decode().strip())
        print('Sandbox token set')
    elif opts.action == 'enable-claude':
        enable_claude(opts.id, sys.stdin.buffer.read(262145))
        print('Claude Code hooks installed')
    elif opts.action in ('shell', 'start'):
        start(opts.id)
        if opts.action == 'shell':
            sys.exit(shell(opts.id, opts.agent))
    elif opts.action == 'stop':
        stop(opts.id)
    elif opts.action == 'delete':
        if opts.confirm != opts.id:
            parser.error('Deletion requires --confirm with the exact sandbox ID')
        try:
            delete(opts.id, opts.forget_evidence)
        except ValueError as error:
            parser.error(str(error))
