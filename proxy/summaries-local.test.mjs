import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readToken } from './local-token.mjs';

async function startProxy(t, envOverrides) {
  const dir = await mkdtemp(join(tmpdir(), 'raytace-local-summary-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'proxy/raytace-proxy.mjs'], {
    env: {
      ...process.env,
      RAYTACE_PORT: '0',
      RAYTACE_PROVIDER: 'native',
      RAYTACE_DATA_DIR: dir,
      RAYTACE_STORE: join(dir, 'events.jsonl'),
      ...envOverrides,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit');
  t.after(async () => { if (child.exitCode === null) child.kill('SIGTERM'); await exited; });
  const url = await new Promise((resolve, reject) => {
    child.stdout.on('data', (data) => {
      const match = String(data).match(/http:\/\/127\.0\.0\.1:\d+/);
      if (match) resolve(match[0]);
    });
    child.stderr.on('data', (data) => reject(new Error(String(data))));
    child.on('exit', (code) => reject(new Error(`Proxy exited: ${code}`)));
  });
  const token = readToken(dir);
  const authed = (path, init = {}) => fetch(`${url}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${token}`, ...init.headers },
  });
  return { url, authed };
}

test('native proxy serves local OpenAI-compatible step summaries and caches them in SQLite', { timeout: 15000 }, async (t) => {
  let localCalls = 0;
  const localServer = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    localCalls += 1;
    assert.equal(req.url, '/v1/chat/completions?api-version=test');
    assert.equal(req.headers.authorization, 'Bearer test-local-key');
    assert.equal(body.model, 'qwen2.5:7b');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{ message: { content: 'Listed the files in the project.' } }],
      usage: { prompt_tokens: 30, completion_tokens: 7 },
    }));
  });
  localServer.listen(0, '127.0.0.1');
  await once(localServer, 'listening');
  t.after(() => { localServer.closeAllConnections(); localServer.close(); });

  const openaiUpstream = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'resp_1', status: 'completed', output: [{ type: 'message', content: 'Done.' }] }));
  });
  openaiUpstream.listen(0, '127.0.0.1');
  await once(openaiUpstream, 'listening');
  t.after(() => { openaiUpstream.closeAllConnections(); openaiUpstream.close(); });

  const { authed } = await startProxy(t, {
    RAYTACE_OPENAI_UPSTREAM: `http://127.0.0.1:${openaiUpstream.address().port}`,
    RAYTACE_LOCAL_URL: `http://127.0.0.1:${localServer.address().port}/v1?api-version=test`,
    RAYTACE_LOCAL_MODEL: 'qwen2.5:7b',
    RAYTACE_LOCAL_API_KEY: 'test-local-key',
  });

  // Capture one native exchange (no OpenRouter key configured).
  const captured = await authed('/v1/responses', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gpt-5', input: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(captured.status, 200);
  const tracesRes = await authed('/raytace/traces');
  const { traces } = await tracesRes.json();
  const exchangeId = traces[0].requests[0].id;

  const before = await (await authed(`/raytace/summaries/${exchangeId}`)).json();
  assert.equal(before.summary, null);
  assert.equal(before.model, 'qwen2.5:7b');

  const postRes = await authed('/raytace/summaries', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-raytace-experiment': '1' },
    body: JSON.stringify({ exchange_id: exchangeId }),
  });
  assert.equal(postRes.status, 200);
  const created = await postRes.json();
  assert.equal(created.text, 'Listed the files in the project.');
  assert.equal(created.backend, 'local');
  assert.equal(created.model, 'qwen2.5:7b');
  assert.equal(localCalls, 1);

  // Subsequent GET serves the cached SQLite row without hitting localServer again.
  const after = await (await authed(`/raytace/summaries/${exchangeId}`)).json();
  assert.equal(after.summary.text, 'Listed the files in the project.');
  assert.equal(after.summary.backend, 'local');
  assert.equal(localCalls, 1);
});

test('proxy skips local summary gracefully when local model server is unreachable', { timeout: 15000 }, async (t) => {
  // Bind and immediately close a port so connections fail with ECONNREFUSED.
  const dead = createServer();
  dead.listen(0, '127.0.0.1');
  await once(dead, 'listening');
  const deadPort = dead.address().port;
  await new Promise((resolve) => dead.close(resolve));

  const openaiUpstream = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'resp_2', status: 'completed', output: [{ type: 'message', content: 'Done.' }] }));
  });
  openaiUpstream.listen(0, '127.0.0.1');
  await once(openaiUpstream, 'listening');
  t.after(() => { openaiUpstream.closeAllConnections(); openaiUpstream.close(); });

  const { authed } = await startProxy(t, {
    RAYTACE_OPENAI_UPSTREAM: `http://127.0.0.1:${openaiUpstream.address().port}`,
    RAYTACE_LOCAL_URL: `http://127.0.0.1:${deadPort}/v1`,
    RAYTACE_LOCAL_MODEL: 'qwen2.5:7b',
  });

  await authed('/v1/responses', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gpt-5', input: [{ role: 'user', content: 'hi' }] }),
  });
  const { traces } = await (await authed('/raytace/traces')).json();
  const exchangeId = traces[0].requests[0].id;

  const res = await authed('/raytace/summaries', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-raytace-experiment': '1' },
    body: JSON.stringify({ exchange_id: exchangeId }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.skipped, true);
  assert.equal(body.text, null);
  assert.equal(body.backend, 'local');

  // Failure was not cached in SQLite.
  const cached = await (await authed(`/raytace/summaries/${exchangeId}`)).json();
  assert.equal(cached.summary, null);
});
