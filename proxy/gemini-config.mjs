import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { AGENTS } from '../src/agents.mjs';

export const GEMINI_PROXY_PORT = '8797';
export const AGY_SETTINGS_PATH = '~/.gemini/antigravity-cli/settings.json';

function buildGoogleAgentEnv(agent, {
  port = GEMINI_PROXY_PORT,
  baseUrl = null,
  sessionId = randomUUID(),
  sessionStartedAt = new Date().toISOString(),
  env = process.env,
} = {}) {
  const base = String(baseUrl || `http://127.0.0.1:${port}`).replace(/\/+$/, '');
  return {
    ...env,
    GOOGLE_GEMINI_BASE_URL: base,
    GEMINI_API_BASE: base,
    RAYTRACE_PROXY_URL: base,
    RAYTRACE_SESSION_ID: sessionId,
    RAYTRACE_SESSION_STARTED_AT: sessionStartedAt,
    RAYTRACE_AGENT: agent,
  };
}

function buildSessionHeaders(agent, {
  sessionId = randomUUID(),
  sessionStartedAt = new Date().toISOString(),
  sandboxToken = null,
} = {}) {
  return {
    'x-raytace-session-id': sessionId,
    'x-raytace-session-started-at': sessionStartedAt,
    'x-raytace-agent': agent,
    ...(sandboxToken ? { 'x-raytace-sandbox-token': sandboxToken } : {}),
  };
}

/**
 * Builds the environment variables required so `@google/gemini-cli` routes all
 * model requests through the local RayTrace proxy (or sandbox bridge) while
 * preserving the user's `GEMINI_API_KEY` and attaching session attribution.
 */
export function geminiEnv(config = { mode: 'native', models: {} }, {
  port = GEMINI_PROXY_PORT,
  baseUrl = null,
  sessionId = randomUUID(),
  sessionStartedAt = new Date().toISOString(),
  sandbox = false,
  systemSettingsPath = null,
  env = process.env,
} = {}) {
  const next = buildGoogleAgentEnv('gemini', { port, baseUrl, sessionId, sessionStartedAt, env });
  if (systemSettingsPath) next.GEMINI_CLI_SYSTEM_SETTINGS_PATH = systemSettingsPath;
  if (sandbox && !next.GEMINI_CLI_SYSTEM_SETTINGS_PATH) {
    next.GEMINI_CLI_SYSTEM_SETTINGS_PATH = '/etc/gemini-cli/settings.json';
  }
  return next;
}

/**
 * Builds the environment variables required so Antigravity CLI (`agy`) routes
 * Gemini API-key requests through the local RayTrace proxy (or sandbox bridge)
 * while preserving Google OAuth / ADC (`AGY_ADC_AUTH`, `GOOGLE_APPLICATION_CREDENTIALS`)
 * and `AGY_*` / `ANTIGRAVITY_*` settings cleanly.
 */
export function agyEnv(config = { mode: 'native', models: {} }, {
  port = GEMINI_PROXY_PORT,
  baseUrl = null,
  sessionId = randomUUID(),
  sessionStartedAt = new Date().toISOString(),
  sandbox = false,
  env = process.env,
} = {}) {
  const next = buildGoogleAgentEnv('agy', { port, baseUrl, sessionId, sessionStartedAt, env });
  const useAdc = String(next.AGY_ADC_AUTH || '').toLowerCase() === 'true';
  if (!next.GEMINI_API_KEY && !useAdc) {
    const fallbackKey = next.AGY_API_KEY || next.ANTIGRAVITY_API_KEY;
    if (fallbackKey) next.GEMINI_API_KEY = fallbackKey;
  }
  if (sandbox) {
    next.AGY_CLI_DISABLE_AUTO_UPDATE = next.AGY_CLI_DISABLE_AUTO_UPDATE || 'true';
  }
  return next;
}

/**
 * Builds CLI arguments for `gemini`, forwarding user args and adding `--yolo`
 * automatically inside sandboxes when no approval flag was already supplied.
 */
export function geminiArgs(_config, args = [], { sandbox = false } = {}) {
  const forwarded = [...args];
  if (sandbox && !forwarded.some((arg) => arg === '--yolo' || arg === '-y' || arg === '--approval-mode' || arg.startsWith('--approval-mode='))) {
    return ['--yolo', ...forwarded];
  }
  return forwarded;
}

/**
 * Builds CLI arguments for `agy`, forwarding user args and adding
 * `--dangerously-skip-permissions` automatically inside sandboxes when no
 * permission/mode override was already supplied.
 */
export function agyArgs(_config, args = [], { sandbox = false } = {}) {
  const forwarded = [...args];
  if (sandbox && !forwarded.some((arg) =>
    arg === '--dangerously-skip-permissions' || arg === '--mode' || arg.startsWith('--mode='))) {
    return ['--dangerously-skip-permissions', ...forwarded];
  }
  return forwarded;
}

/** Session HTTP headers attached when forwarding Gemini CLI requests to RayTrace. */
export function geminiSessionHeaders(options = {}) {
  return buildSessionHeaders('gemini', options);
}

/** Session HTTP headers attached when forwarding Antigravity CLI requests to RayTrace. */
export function agySessionHeaders(options = {}) {
  return buildSessionHeaders('agy', options);
}

/** Shared loopback relay launcher for Google CLI agents (`gemini`, `agy`). */
export async function launchGoogleCliWithRelay({
  agent,
  binary,
  label,
  config,
  args = process.argv.slice(2),
  buildArgs,
  buildEnv,
  buildHeaders,
  port = process.env.RAYTACE_PORT || GEMINI_PROXY_PORT,
  sessionId = randomUUID(),
  sessionStartedAt = new Date().toISOString(),
  beforeSpawn = null,
}) {
  const upstreamProxy = `http://127.0.0.1:${port}`;
  const sessionHeaders = buildHeaders({ sessionId, sessionStartedAt });

  const relay = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = chunks.length ? Buffer.concat(chunks) : undefined;
      const headers = Object.fromEntries(Object.entries(req.headers).filter(([k]) => !['host', 'content-length', 'connection'].includes(k)));
      Object.assign(headers, sessionHeaders);
      const upstream = await fetch(`${upstreamProxy}${req.url}`, {
        method: req.method,
        headers,
        body: ['GET', 'HEAD'].includes(req.method || '') ? undefined : body,
        duplex: 'half',
      });
      const outHeaders = Object.fromEntries(upstream.headers);
      delete outHeaders['content-encoding'];
      delete outHeaders['transfer-encoding'];
      res.writeHead(upstream.status, outHeaders);
      if (!upstream.body) { res.end(); return; }
      for await (const chunk of upstream.body) res.write(chunk);
      res.end();
    } catch (error) {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: `RayTrace ${label} relay failed: ${error.message}` }));
    }
  });

  relay.listen(0, '127.0.0.1');
  await once(relay, 'listening');
  const relayBase = `http://127.0.0.1:${relay.address().port}`;
  const env = buildEnv(config, { port, baseUrl: relayBase, sessionId, sessionStartedAt });
  if (beforeSpawn) beforeSpawn(env);

  const child = spawn(binary, buildArgs(config, args), { stdio: 'inherit', env });
  child.on('error', (error) => {
    relay.close();
    console.error(`Could not launch ${label}: ${error.message}`);
    process.exitCode = 1;
  });
  child.on('exit', (code, signal) => {
    relay.close();
    if (signal) process.kill(process.pid, signal);
    else process.exitCode = code ?? 1;
  });
  return { agent, relay, child };
}

/** Checks whether `~/.gemini/antigravity-cli/settings.json` enables `modelProvider: "gemini"` when an API key is set. */
export function hasAgyGeminiProviderConfigured(homeDir = homedir()) {
  const settingsFile = join(homeDir, '.gemini', 'antigravity-cli', 'settings.json');
  if (!existsSync(settingsFile)) return false;
  try {
    const parsed = JSON.parse(readFileSync(settingsFile, 'utf8'));
    return parsed?.modelProvider === 'gemini';
  } catch {
    return false;
  }
}

export const GEMINI_SANDBOX_COMMAND = AGENTS.gemini.command;
export const AGY_SANDBOX_COMMAND = AGENTS.agy.command;
