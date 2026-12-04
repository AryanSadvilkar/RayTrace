import test from 'node:test';
import assert from 'node:assert/strict';
import { TOKEN_ENV, codexArgs } from './codex-config.mjs';
import { openrouterModels, providerConfig } from './providers.mjs';

const openrouterConfig = providerConfig({
  RAYTACE_PROVIDER: 'openrouter',
  OPENROUTER_API_KEY: 'sk-or-secret-value',
  RAYTACE_OPENROUTER_MODEL: 'coder',
});

const nativeConfig = providerConfig({ RAYTACE_PROVIDER: 'native' });

test('TOKEN_ENV exposes the env var name and non-openrouter modes pass args through unchanged', () => {
  assert.equal(TOKEN_ENV, 'RAYTRACE_API_TOKEN');
  const original = ['exec', '--model', 'gpt-5', 'summarize'];
  assert.equal(codexArgs(nativeConfig, original), original);
  assert.equal(codexArgs({ mode: 'custom' }, original), original);
});

test('codexArgs emits provider overrides, session headers, custom port and default model', () => {
  const input = ['exec', 'fix tests'];
  const args = codexArgs(openrouterConfig, input, 9123);

  // Input array is not mutated.
  assert.deepEqual(input, ['exec', 'fix tests']);

  assert.ok(args.includes('model_provider="raytace_openrouter"'));
  assert.ok(args.includes('model_providers.raytace_openrouter.name="OpenRouter via RayTrace"'));
  assert.ok(args.includes('model_providers.raytace_openrouter.wire_api="responses"'));
  assert.ok(args.includes('model_providers.raytace_openrouter.requires_openai_auth=false'));
  assert.ok(args.includes(`model_providers.raytace_openrouter.env_key="${TOKEN_ENV}"`));
  assert.ok(args.includes('model_providers.raytace_openrouter.base_url="http://127.0.0.1:9123/v1"'));
  assert.equal(args.some((arg) => arg.includes('sk-or-secret-value')), false);

  const headerArg = args.find((arg) => arg.startsWith('model_providers.raytace_openrouter.http_headers='));
  assert.ok(headerArg);
  const match = headerArg.match(/"x-raytace-session-id" = "([^"]+)", "x-raytace-session-started-at" = "([^"]+)"/);
  assert.ok(match, headerArg);
  assert.match(match[1], /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
  assert.ok(!Number.isNaN(Date.parse(match[2])));

  // Distinct invocations generate distinct session IDs.
  const secondArgs = codexArgs(openrouterConfig, []);
  assert.ok(secondArgs.includes('model_providers.raytace_openrouter.base_url="http://127.0.0.1:8797/v1"'));
  const secondHeader = secondArgs.find((arg) => arg.startsWith('model_providers.raytace_openrouter.http_headers='));
  assert.notEqual(secondHeader, headerArg);

  assert.deepEqual(args.slice(-4), ['-m', openrouterModels.coder, 'exec', 'fix tests']);
});

test('codexArgs resolves aliases and full IDs for -m, --model, -m= and --model= without duplicating -m', () => {
  for (const [flagArgs, expectedFlag] of [
    [['-m', 'deepseek'], '-m'],
    [['--model', 'deepseek'], '--model'],
    [['-m=deepseek'], '--model'],
    [['--model=deepseek'], '--model'],
    [['--model', openrouterModels.deepseek], '--model'],
  ]) {
    const out = codexArgs(openrouterConfig, ['exec', ...flagArgs, 'prompt']);
    const modelFlags = out.filter((arg) => arg === '-m' || arg === '--model');
    assert.deepEqual(modelFlags, [expectedFlag]);
    assert.deepEqual(out.slice(-4), ['exec', expectedFlag, openrouterModels.deepseek, 'prompt']);
  }

  const repeated = codexArgs(openrouterConfig, ['-m', 'coder', '--model=flash']);
  assert.deepEqual(repeated.slice(-4), ['-m', openrouterModels.coder, '--model', openrouterModels.flash]);
});

test('codexArgs stops option parsing at -- and preserves trailing arguments verbatim', () => {
  const withoutModel = codexArgs(openrouterConfig, ['--', '-m', 'unlisted', '--model=literal']);
  assert.deepEqual(withoutModel.slice(-6), ['-m', openrouterModels.coder, '--', '-m', 'unlisted', '--model=literal']);

  const withModelBeforeSeparator = codexArgs(openrouterConfig, ['-m', 'oss', '--', '--model=literal']);
  assert.deepEqual(withModelBeforeSeparator.slice(-4), ['-m', openrouterModels.oss, '--', '--model=literal']);
});

test('codexArgs rejects unknown, missing or empty model values in openrouter mode', () => {
  for (const badArgs of [
    ['-m', 'unknown-alias'],
    ['--model', 'unknown/model'],
    ['-m=unknown'],
    ['--model=unknown'],
    ['-m'],
    ['--model'],
    ['-m='],
    ['--model='],
  ]) {
    assert.throws(() => codexArgs(openrouterConfig, badArgs), /not in/, JSON.stringify(badArgs));
  }
});
