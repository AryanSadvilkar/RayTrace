import { randomUUID } from 'node:crypto';
import { selectModel } from './providers.mjs';

// Where `raytrace opencode` hands OpenCode the local API token (opencode.mjs).
export const TOKEN_ENV = 'RAYTRACE_API_TOKEN';
export const SANDBOX_TOKEN_ENV = 'RAYTRACE_SANDBOX_TOKEN';
const MODEL_PREFIX = 'raytrace_openrouter/';

/**
 * Generates an OpenCode configuration object (`opencode.json` / `OPENCODE_CONFIG_CONTENT`)
 * that routes provider API calls through the RayTrace proxy or sandbox bridge.
 */
export function opencodeConfig(config = { mode: 'native', models: {} }, {
  port = '8797',
  baseUrl = null,
  sessionId = randomUUID(),
  sessionStartedAt = new Date().toISOString(),
  sandbox = false,
  sandboxTokenEnv = null,
} = {}) {
  const base = String(baseUrl || `http://127.0.0.1:${port}`).replace(/\/+$/, '');
  const openrouterMode = config?.mode === 'openrouter';
  const headers = {
    'x-raytace-session-id': sessionId,
    'x-raytace-session-started-at': sessionStartedAt,
    'x-raytace-agent': 'opencode',
    ...(sandboxTokenEnv ? { 'x-raytace-sandbox-token': `{env:${sandboxTokenEnv}}` } : {}),
  };

  const provider = {
    openai: {
      options: {
        baseURL: `${base}/v1`,
        headers,
        ...(openrouterMode ? { apiKey: `{env:${TOKEN_ENV}}` } : {}),
      },
    },
    anthropic: {
      options: {
        baseURL: `${base}/v1`,
        headers,
      },
    },
    openrouter: {
      options: {
        baseURL: openrouterMode ? `${base}/v1` : `${base}/openrouter/v1`,
        headers,
        ...(openrouterMode ? { apiKey: `{env:${TOKEN_ENV}}` } : {}),
      },
    },
  };

  if (openrouterMode) {
    provider.raytrace_openrouter = {
      npm: '@ai-sdk/openai-compatible',
      name: 'OpenRouter via RayTrace',
      options: {
        baseURL: `${base}/v1`,
        // By env var name, never raw value: config strings can appear in process inspection.
        apiKey: `{env:${TOKEN_ENV}}`,
        headers,
      },
      models: Object.fromEntries(
        Object.entries(config.models || {}).map(([alias, id]) => [id, { name: `${id} (${alias})` }]),
      ),
    };
  }

  return {
    $schema: 'https://opencode.ai/config.json',
    ...(sandbox ? { permission: 'allow' } : {}),
    provider,
  };
}

/**
 * Environment variables for launching OpenCode routed through RayTrace's proxy.
 */
export function opencodeEnv(config = { mode: 'native', models: {} }, {
  port = '8797',
  token = '',
  baseUrl = null,
  sessionId = randomUUID(),
  sessionStartedAt = new Date().toISOString(),
  sandbox = false,
  sandboxTokenEnv = null,
  env = process.env,
} = {}) {
  const base = String(baseUrl || `http://127.0.0.1:${port}`).replace(/\/+$/, '');
  const cfg = opencodeConfig(config, { port, baseUrl: base, sessionId, sessionStartedAt, sandbox, sandboxTokenEnv });
  const next = {
    ...env,
    OPENAI_BASE_URL: `${base}/v1`,
    ANTHROPIC_BASE_URL: `${base}/v1`,
    OPENCODE_CONFIG_CONTENT: JSON.stringify(cfg),
  };
  if (sandbox) next.OPENCODE_PERMISSION = '{"*":"allow"}';
  if (config?.mode === 'openrouter') {
    next[TOKEN_ENV] = token ?? '';
    next.OPENAI_API_KEY = token ?? '';
    next.OPENROUTER_API_KEY = token ?? '';
  }
  return next;
}

/**
 * CLI arguments for `opencode`, resolving `--model` / `-m` aliases in OpenRouter
 * mode and passing native flags straight through otherwise.
 */
export function opencodeArgs(config, args = []) {
  if (config?.mode !== 'openrouter') return args;
  const forwarded = [];
  let hasModel = false;
  const resolveModelFlag = (raw) => {
    const stripped = typeof raw === 'string' && raw.startsWith(MODEL_PREFIX)
      ? raw.slice(MODEL_PREFIX.length)
      : raw;
    return `${MODEL_PREFIX}${selectModel(config, stripped)}`;
  };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--') { forwarded.push(...args.slice(i)); break; }
    if (arg === '-m' || arg === '--model') {
      hasModel = true;
      forwarded.push(arg, resolveModelFlag(args[++i]));
    } else if (arg.startsWith('--model=') || arg.startsWith('-m=')) {
      hasModel = true;
      forwarded.push('--model', resolveModelFlag(arg.slice(arg.indexOf('=') + 1)));
    } else {
      forwarded.push(arg);
    }
  }
  return [
    ...(hasModel ? [] : ['-m', `${MODEL_PREFIX}${config.defaultModel}`]),
    ...forwarded,
  ];
}
