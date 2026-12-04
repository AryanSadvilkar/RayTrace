import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readToken } from './local-token.mjs';

test('an unusual SSE frame does not turn a successful model response into a proxy error', { timeout: 15000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'raytrace-stream-'));
  const body = 'data: null\n\ndata: {"usage":{"input_tokens":12,"output_tokens":3}}\n\ndata: [DONE]\n\n';
  const upstream = createServer((req, res) => { req.resume(); res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(body); });
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'proxy/raytace-proxy.mjs'], {
    env: { ...process.env, RAYTACE_PORT: '0', RAYTACE_PROVIDER: 'native', RAYTACE_GVISOR_FORWARDER: '0', RAYTACE_DATA_DIR: directory,
      RAYTACE_OPENAI_UPSTREAM: `http://127.0.0.1:${upstream.address().port}` }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit');
  t.after(async () => { if (child.exitCode === null) child.kill(); await exited; await rm(directory, { recursive: true, force: true }); });
  const url = await new Promise((resolve, reject) => {
    child.stdout.on('data', (data) => { const match = String(data).match(/http:\/\/127\.0\.0\.1:\d+/); if (match) resolve(match[0]); });
    child.on('exit', (code) => reject(new Error(`Proxy exited: ${code}`)));
  });
  const token = readToken(directory);
  const response = await fetch(`${url}/v1/responses`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ model: 'fixture', stream: true, input: [{ role: 'user', content: 'Hello' }] }) });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), body);
});
