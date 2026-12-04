import test from 'node:test';
import assert from 'node:assert/strict';
import { providerConfig, routeRequest, openrouterModels, localProviderConfig, requestLocalChatCompletion } from './providers.mjs';
import { codexArgs, TOKEN_ENV } from './codex-config.mjs';

const config = providerConfig({ RAYTACE_PROVIDER: 'openrouter', OPENROUTER_API_KEY: 'router-test' });
const request = { method: 'POST', url: '/v1/responses', headers: { authorization: 'Bearer native-secret', 'openai-organization': 'private-org', 'x-api-key': 'private-key' } };
const body = (model, extra = {}) => Buffer.from(JSON.stringify({ model, input: [], ...extra }));

test('all aliases and IDs route to the configured model with isolated credentials', () => {
  for (const [alias, id] of Object.entries(openrouterModels)) for (const model of [alias, id]) {
    const routed = routeRequest(config, request, body(model));
    assert.equal(routed.payload.model, id);
    assert.equal(routed.url, 'https://openrouter.ai/api/v1/responses');
    assert.deepEqual(routed.headers, { 'content-type': 'application/json', authorization: 'Bearer router-test' });
    assert.equal(JSON.parse(routed.body).model, id);
  }
  assert.equal(routeRequest(config, request, body('native-model')).payload.model, openrouterModels.coder);
  const chat = routeRequest(config, { ...request, url: '/v1/chat/completions' }, body('flash', { messages: [] }));
  assert.equal(chat.payload.model, openrouterModels.flash);
});

test('disabled configuration preserves native requests and Anthropic stays native', () => {
  const native = providerConfig({ OPENROUTER_API_KEY: 'unused', RAYTACE_OPENROUTER_MODEL: 'flash' });
  const input = body('native-model');
  const routed = routeRequest(native, request, input);
  assert.equal(routed.provider, 'openai');
  assert.equal(routed.body, input);
  assert.equal(routed.headers.authorization, 'Bearer native-secret');
  assert.equal(routeRequest(config, { ...request, url: '/v1/messages' }, input).provider, 'anthropic');
});

test('invalid configuration and incompatible requests fail without provider fallback', () => {
  assert.throws(() => providerConfig({ RAYTACE_PROVIDER: 'openrouter' }), /OPENROUTER_API_KEY/);
  assert.throws(() => providerConfig({ RAYTACE_PROVIDER: 'typo' }), /native or openrouter/);
  assert.throws(() => routeRequest(config, request, body('unlisted/expensive-model')), /not in/);
  assert.throws(() => routeRequest(config, request, Buffer.from('invalid')), /JSON object/);
  assert.throws(() => routeRequest(config, { ...request, url: '/v1/responses/compact' }, body('coder')), /supports POST/);
  for (const extra of [{ store: true }, { previous_response_id: 'old' }, { conversation: 'old' }]) {
    assert.throws(() => routeRequest(config, request, body('coder', extra)), /full conversation/);
  }
});

test('custom model catalogs replace defaults and support aliases and full IDs', () => {
  const custom = providerConfig({ RAYTACE_PROVIDER: 'openrouter', OPENROUTER_API_KEY: 'test',
    RAYTACE_OPENROUTER_MODELS: '{"x":"example/model-x","y":"example/model-y"}' });
  assert.equal(custom.defaultModel, 'example/model-x');
  for (const model of ['y', 'example/model-y']) {
    assert.equal(routeRequest(custom, request, body(model)).payload.model, 'example/model-y');
  }
  assert.throws(() => routeRequest(custom, request, body(openrouterModels.coder)), /not in/);
  for (const catalog of ['invalid', '[]', '{}', 'null', '{"x":42}', '{"x":"missing-provider"}', '{"bad alias":"a/b"}']) {
    assert.throws(() => providerConfig({ RAYTACE_PROVIDER: 'openrouter', OPENROUTER_API_KEY: 'test', RAYTACE_OPENROUTER_MODELS: catalog }), /RAYTACE_OPENROUTER_MODELS/);
  }
  assert.throws(() => providerConfig({ RAYTACE_PROVIDER: 'openrouter', OPENROUTER_API_KEY: 'test',
    RAYTACE_OPENROUTER_MODELS: '{"x":"example/model-x"}', RAYTACE_OPENROUTER_MODEL: 'coder' }), /configured alias/);
  assert.equal(providerConfig({ RAYTACE_OPENROUTER_MODELS: 'invalid' }).mode, 'native');
});

test('Codex launcher resolves model flags without injecting duplicate model flags', () => {
  for (const flags of [['--model', 'deepseek'], ['-m', 'deepseek'], ['--model=deepseek'], ['-m=deepseek']]) {
    const args = codexArgs(config, ['exec', ...flags, 'Fix login']);
    assert.equal(args.filter((arg) => arg === '-m' || arg === '--model').length, 1);
    assert.ok(args.includes(openrouterModels.deepseek));
    assert.equal(args.at(-1), 'Fix login');
  }
  assert.throws(() => codexArgs(config, ['--model', 'typo']), /not in/);
  assert.throws(() => codexArgs(config, ['--model']), /not in/);
  assert.deepEqual(codexArgs(config, ['--', '--model=literal-prompt']).slice(-2), ['--', '--model=literal-prompt']);
  const nativeArgs = ['--model', 'native-model'];
  assert.deepEqual(codexArgs(providerConfig({}), nativeArgs), nativeArgs);
});

test('Codex is told where to find the local API token, never the token itself', () => {
  assert.ok(codexArgs(config, ['exec']).includes(`model_providers.raytace_openrouter.env_key="${TOKEN_ENV}"`));
});

test('localProviderConfig validates URL/model pairs and normalizes trailing slashes', () => {
  assert.equal(localProviderConfig({}), null);
  assert.deepEqual(
    localProviderConfig({ RAYTACE_LOCAL_URL: 'http://127.0.0.1:11434/v1///', RAYTACE_LOCAL_MODEL: 'qwen2.5:7b' }),
    { backend: 'local', url: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:7b', apiKey: null },
  );
  assert.deepEqual(
    localProviderConfig({ RAYTACE_LOCAL_URL: 'https://llm.local/v1', RAYTACE_LOCAL_MODEL: 'llama3.2:3b', RAYTACE_LOCAL_API_KEY: 'local-secret' }),
    { backend: 'local', url: 'https://llm.local/v1', model: 'llama3.2:3b', apiKey: 'local-secret' },
  );
  assert.throws(() => localProviderConfig({ RAYTACE_LOCAL_URL: 'http://127.0.0.1:11434/v1' }), /RAYTACE_LOCAL_MODEL/);
  assert.throws(() => localProviderConfig({ RAYTACE_LOCAL_MODEL: 'qwen2.5:7b' }), /RAYTACE_LOCAL_URL/);
  assert.throws(() => localProviderConfig({ RAYTACE_LOCAL_URL: 'not-a-url', RAYTACE_LOCAL_MODEL: 'qwen2.5:7b' }), /valid http/);
  assert.throws(() => localProviderConfig({ RAYTACE_LOCAL_URL: 'ftp://127.0.0.1:11434/v1', RAYTACE_LOCAL_MODEL: 'qwen2.5:7b' }), /http:\/\/ or https:\/\//);
  for (const url of ['https://user:password@llm.local/v1', 'https://llm.local/v1#fragment']) {
    assert.throws(() => localProviderConfig({ RAYTACE_LOCAL_URL: url, RAYTACE_LOCAL_MODEL: 'example' }), /credentials or a fragment/);
  }
});

test('local summary endpoint appends the path before preserving query parameters', async () => {
  const config = localProviderConfig({ RAYTACE_LOCAL_URL: 'https://llm.local/v1///?api-version=1&suffix=a/', RAYTACE_LOCAL_MODEL: 'example' });
  let requested;
  await requestLocalChatCompletion(config, { user: 'hello', fetchImpl: async (url) => {
    requested = url;
    return new Response(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }));
  } });
  assert.equal(requested, 'https://llm.local/v1/chat/completions?api-version=1&suffix=a/');
});

test('requestLocalChatCompletion calls /chat/completions, strips <think> blocks, and surfaces failures', async () => {
  const seen = [];
  const mockFetch = async (url, init) => {
    seen.push({ url, init: { ...init, body: JSON.parse(init.body) } });
    return new Response(JSON.stringify({
      choices: [{ message: { content: '<think>reasoning trace</think>\nConfirmed the build passed.' } }],
      usage: { prompt_tokens: 42, completion_tokens: 8 },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const localCfg = { backend: 'local', url: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:7b', apiKey: 'secret-token' };
  const result = await requestLocalChatCompletion(localCfg, { system: 'Summarize.', user: '{"a":1}', maxTokens: 120, fetchImpl: mockFetch });
  assert.equal(seen[0].url, 'http://127.0.0.1:11434/v1/chat/completions');
  assert.equal(seen[0].init.headers.authorization, 'Bearer secret-token');
  assert.equal(seen[0].init.body.model, 'qwen2.5:7b');
  assert.equal(seen[0].init.body.max_tokens, 120);
  assert.deepEqual(seen[0].init.body.messages, [
    { role: 'system', content: 'Summarize.' },
    { role: 'user', content: '{"a":1}' },
  ]);
  assert.deepEqual(result, {
    text: 'Confirmed the build passed.',
    usage: { input_tokens: 42, output_tokens: 8 },
  });

  await assert.rejects(
    () => requestLocalChatCompletion({ ...localCfg, apiKey: null }, {
      user: 'x',
      fetchImpl: async () => new Response('model not found', { status: 404 }),
    }),
    /HTTP 404: model not found/,
  );
  await assert.rejects(
    () => requestLocalChatCompletion(localCfg, {
      user: 'x',
      fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content: '<think>only thinking</think>' } }] }), { status: 200 }),
    }),
    /only reasoning tokens/,
  );
  await assert.rejects(
    () => requestLocalChatCompletion(localCfg, {
      user: 'x',
      fetchImpl: async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:11434'); },
    }),
    /ECONNREFUSED/,
  );
});
