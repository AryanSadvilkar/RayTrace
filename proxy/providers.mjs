// Edit this shortlist to change the models available through OpenRouter.
export const openrouterModels = Object.freeze({
  coder: 'qwen/qwen3-coder',
  deepseek: 'deepseek/deepseek-v3.2',
  oss: 'openai/gpt-oss-120b',
  flash: 'google/gemini-2.5-flash-lite',
});

function configuredModels(value) {
  if (!value) return openrouterModels;
  let models;
  try { models = JSON.parse(value); } catch { throw new Error('RAYTACE_OPENROUTER_MODELS must be a JSON object mapping aliases to model IDs.'); }
  if (!models || typeof models !== 'object' || Array.isArray(models) || !Object.keys(models).length ||
      Object.entries(models).some(([alias, id]) => !/^[a-zA-Z0-9_-]+$/.test(alias) ||
        typeof id !== 'string' || !/^[^\s/]+\/[^\s]+$/.test(id))) {
    throw new Error('RAYTACE_OPENROUTER_MODELS requires at least one alias mapped to a provider/model ID.');
  }
  return Object.freeze(models);
}

export function selectModel(config, requested, { allowNativeDefault = false } = {}) {
  if (Object.hasOwn(config.models, requested)) return config.models[requested];
  if (Object.values(config.models).includes(requested)) return requested;
  if (allowNativeDefault && (requested == null || typeof requested === 'string' && !requested.includes('/'))) return config.defaultModel;
  throw new Error('OpenRouter model is not in the configured model list. Use an alias or full ID from RAYTACE_OPENROUTER_MODELS (or proxy/providers.mjs).');
}

export function providerConfig(env = process.env) {
  const mode = env.RAYTACE_PROVIDER || 'native';
  if (!['native', 'openrouter'].includes(mode)) throw new Error('RAYTACE_PROVIDER must be native or openrouter.');
  const models = mode === 'openrouter' ? configuredModels(env.RAYTACE_OPENROUTER_MODELS) : openrouterModels;
  const model = env.RAYTACE_OPENROUTER_MODEL || Object.keys(models)[0];
  const defaultModel = Object.hasOwn(models, model) ? models[model] : model;
  if (mode === 'openrouter' && !env.OPENROUTER_API_KEY?.trim()) throw new Error('Set OPENROUTER_API_KEY in .env before enabling OpenRouter.');
  if (mode === 'openrouter' && !Object.values(models).includes(defaultModel)) throw new Error('RAYTACE_OPENROUTER_MODEL must be a configured alias or model ID.');
  return { mode, models, defaultModel, apiKey: env.OPENROUTER_API_KEY, upstreams: {
    openai: env.RAYTACE_OPENAI_UPSTREAM || 'https://api.openai.com',
    anthropic: env.RAYTACE_ANTHROPIC_UPSTREAM || 'https://api.anthropic.com',
    openrouter: (env.RAYTACE_OPENROUTER_UPSTREAM || 'https://openrouter.ai/api').replace(/\/$/, ''),
    gemini: (env.RAYTACE_GEMINI_UPSTREAM || 'https://generativelanguage.googleapis.com').replace(/\/$/, ''),
  } };
}

export function routeRequest(config, req, body) {
  const rawUrl = req.url || '';
  const routePath = rawUrl.split('?')[0];
  const geminiPrefix = routePath.startsWith('/gemini/v1');
  const upstreamUrlPath = geminiPrefix ? rawUrl.slice('/gemini'.length) : rawUrl;
  const upstreamRoutePath = geminiPrefix ? routePath.slice('/gemini'.length) : routePath;
  const gemini = geminiPrefix
    || upstreamRoutePath.startsWith('/v1beta/')
    || /^\/v1\/models\/[^/]+:(?:streamG|g)enerateContent$/.test(upstreamRoutePath)
    || req.headers['x-raytace-upstream'] === 'gemini';
  const anthropic = !gemini && (req.headers['anthropic-version'] || upstreamRoutePath.startsWith('/v1/messages'));
  const provider = gemini ? 'gemini' : anthropic ? 'anthropic' : config.mode === 'openrouter' ? 'openrouter' : 'openai';
  let payload = null;
  try { payload = JSON.parse(body); } catch { /* Native non-JSON requests pass through. */ }
  let headers = Object.fromEntries(Object.entries(req.headers).filter(([key]) =>
    !['host', 'content-length', 'connection'].includes(key) && !key.startsWith('x-raytace-')));
  if (provider === 'openrouter') {
    if (req.method !== 'POST' || !['/v1/responses', '/v1/chat/completions'].includes(upstreamRoutePath)) {
      throw new Error('OpenRouter routing supports POST /v1/responses and /v1/chat/completions only.');
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('OpenRouter requests require a JSON object.');
    if (upstreamRoutePath === '/v1/responses' && (payload.store === true || payload.previous_response_id || payload.conversation)) {
      throw new Error('OpenRouter requires full conversation history with store:false and no previous_response_id or conversation. Start a fresh session.');
    }
    // Native model names use the configured default; explicit aliases/IDs select a model.
    const model = selectModel(config, payload.model, { allowNativeDefault: true });
    payload = { ...payload, model };
    body = Buffer.from(JSON.stringify(payload));
    // Never send the client's OpenAI/ChatGPT credentials or account headers to OpenRouter.
    headers = { 'content-type': 'application/json', authorization: `Bearer ${config.apiKey}` };
  }
  return { provider, payload, body, headers, url: `${config.upstreams[provider]}${upstreamUrlPath}` };
}

/**
 * Validates a local summary server's base URL and returns it normalized:
 * http(s) only, no credentials or fragment, and trailing slashes trimmed from
 * the path only, so query values are kept exactly as typed. Shared by the
 * proxy (RAYTACE_LOCAL_URL) and `raytrace key local`, so the CLI can never
 * save a URL the proxy would refuse at startup.
 */
export function normalizeLocalUrl(rawUrl, { name = 'RAYTACE_LOCAL_URL', keyHint = 'RAYTACE_LOCAL_API_KEY' } = {}) {
  let parsed;
  try { parsed = new URL(rawUrl); } catch { throw new Error(`${name} must be a valid http:// or https:// URL.`); }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error(`${name} must use http:// or https://.`);
  }
  if (parsed.username || parsed.password || parsed.hash) {
    throw new Error(`${name} must not contain credentials or a fragment; use ${keyHint} for authentication.`);
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}${parsed.search}`;
}

/** Local OpenAI-compatible summary server configuration (Ollama, LM Studio, llama.cpp, vLLM). */
export function localProviderConfig(env = process.env) {
  const rawUrl = env.RAYTACE_LOCAL_URL?.trim();
  const model = env.RAYTACE_LOCAL_MODEL?.trim();
  if (!rawUrl && !model) return null;
  if (!rawUrl) throw new Error('Set RAYTACE_LOCAL_URL alongside RAYTACE_LOCAL_MODEL.');
  if (!model) throw new Error('Set RAYTACE_LOCAL_MODEL alongside RAYTACE_LOCAL_URL.');
  const url = normalizeLocalUrl(rawUrl);
  const apiKey = env.RAYTACE_LOCAL_API_KEY?.trim() || null;
  return { backend: 'local', url, model, apiKey };
}

/** Call a local OpenAI-compatible `/chat/completions` endpoint for step summaries. */
export async function requestLocalChatCompletion(
  localConfig,
  { system, user, maxTokens = 160, timeoutMs = 15_000, fetchImpl = fetch } = {},
) {
  if (!localConfig?.url || !localConfig?.model) {
    throw new Error('Local model provider is not configured.');
  }
  const headers = { 'content-type': 'application/json' };
  if (localConfig.apiKey) headers.authorization = `Bearer ${localConfig.apiKey}`;
  const messages = [];
  if (system) messages.push({ role: 'system', content: system });
  messages.push({ role: 'user', content: user });

  const endpoint = new URL(localConfig.url);
  endpoint.pathname = `${endpoint.pathname.replace(/\/+$/, '')}/chat/completions`;
  const response = await fetchImpl(endpoint.toString(), {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: localConfig.model,
      messages,
      max_tokens: maxTokens,
      temperature: 0.2,
      stream: false,
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new Error(`Local model server returned HTTP ${response.status}${detail ? `: ${detail.slice(0, 160)}` : ''}`);
  }
  const data = await response.json();
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || !content.trim()) {
    throw new Error('Local model server returned no message content.');
  }
  // Strip <think>...</think> blocks if a local reasoning model emits them.
  const cleaned = content.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  if (!cleaned) throw new Error('Local model server returned only reasoning tokens with no summary text.');
  return {
    text: cleaned,
    usage: data?.usage
      ? { input_tokens: data.usage.prompt_tokens ?? null, output_tokens: data.usage.completion_tokens ?? null }
      : null,
  };
}
