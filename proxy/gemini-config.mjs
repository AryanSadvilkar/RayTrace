import { randomUUID } from 'node:crypto';
import { AGENTS } from '../src/agents.mjs';

export const GEMINI_PROXY_PORT = '8797';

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
  const base = String(baseUrl || `http://127.0.0.1:${port}`).replace(/\/+$/, '');
  const next = {
    ...env,
    GOOGLE_GEMINI_BASE_URL: base,
    GEMINI_API_BASE: base,
    RAYTRACE_PROXY_URL: base,
    RAYTRACE_SESSION_ID: sessionId,
    RAYTRACE_SESSION_STARTED_AT: sessionStartedAt,
    RAYTRACE_AGENT: 'gemini',
  };
  if (systemSettingsPath) next.GEMINI_CLI_SYSTEM_SETTINGS_PATH = systemSettingsPath;
  if (sandbox && !next.GEMINI_CLI_SYSTEM_SETTINGS_PATH) {
    next.GEMINI_CLI_SYSTEM_SETTINGS_PATH = '/etc/gemini-cli/settings.json';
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

/** Session HTTP headers attached when forwarding Gemini CLI requests to RayTrace. */
export function geminiSessionHeaders({
  sessionId = randomUUID(),
  sessionStartedAt = new Date().toISOString(),
  sandboxToken = null,
} = {}) {
  return {
    'x-raytace-session-id': sessionId,
    'x-raytace-session-started-at': sessionStartedAt,
    'x-raytace-agent': 'gemini',
    ...(sandboxToken ? { 'x-raytace-sandbox-token': sandboxToken } : {}),
  };
}

export const GEMINI_SANDBOX_COMMAND = AGENTS.gemini.command;
