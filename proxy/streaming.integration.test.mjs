import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readToken } from './local-token.mjs';
import { openEvidenceStore } from './evidence-store.mjs';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

test('forwards streamed model data before the upstream response finishes', { timeout: 15000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'raytrace-streaming-'));
  let finish;
  const gate = new Promise((resolve) => { finish = resolve; });
  const first = 'data: {"type":"response.output_text.delta","delta":"hello"}\n\n';
  const last = 'data: {"type":"response.completed","response":{"status":"completed","output":[]}}\n\n';
  const upstream = createServer(async (req, res) => {
    req.resume(); res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(first); await gate; res.end(last);
  });
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'proxy/raytace-proxy.mjs'], {
    env: { ...process.env, RAYTACE_PORT: '0', RAYTACE_PROVIDER: 'native', RAYTACE_GVISOR_FORWARDER: '0', RAYTACE_DATA_DIR: directory, RAYTACE_MAX_BODY_BYTES: '100',
      RAYTACE_OPENAI_UPSTREAM: `http://127.0.0.1:${upstream.address().port}` }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit');
  t.after(async () => { finish(); upstream.closeAllConnections(); upstream.close(); if (child.exitCode === null) child.kill(); await exited; await rm(directory, { recursive: true, force: true }); });
  const url = await new Promise((resolve, reject) => {
    child.stdout.on('data', (data) => { const match = String(data).match(/http:\/\/127\.0\.0\.1:\d+/); if (match) resolve(match[0]); });
    child.on('exit', (code) => reject(new Error(`Proxy exited: ${code}`)));
  });
  const token = readToken(directory);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1500);
  let response;
  try {
    response = await fetch(`${url}/v1/responses`, { method: 'POST', signal: controller.signal,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ model: 'fixture', stream: true, input: [{ role: 'user', content: 'Hello' }] }) });
    const reader = response.body.getReader();
    const chunk = await reader.read();
    assert.equal(new TextDecoder().decode(chunk.value), first);
    finish();
    const remaining = await reader.read();
    assert.equal(new TextDecoder().decode(remaining.value), last);
    assert.equal((await reader.read()).done, true);
    const store = openEvidenceStore(join(directory, 'evidence.db'), { readOnly: true });
    try {
      const [exchange] = store.exchangeRows({ history: true });
      assert.equal(exchange.response.bytes, Buffer.byteLength(first + last));
      assert.equal(exchange.response.sha256, createHash('sha256').update(first + last).digest('hex'));
      assert.equal(exchange.response.payload, null);
    } finally { store.close(); }
  } finally { clearTimeout(timer); finish(); }
});

test('cancelling the client stream closes the upstream request', { timeout: 15000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'raytrace-stream-abort-'));
  let closed;
  const upstreamClosed = new Promise((resolve) => { closed = resolve; });
  const upstream = createServer((req, res) => {
    req.resume(); res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"type":"response.output_text.delta","delta":"hello"}\n\n');
    res.on('close', closed);
  });
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'proxy/raytace-proxy.mjs'], {
    env: { ...process.env, RAYTACE_PORT: '0', RAYTACE_PROVIDER: 'native', RAYTACE_GVISOR_FORWARDER: '0', RAYTACE_DATA_DIR: directory,
      RAYTACE_OPENAI_UPSTREAM: `http://127.0.0.1:${upstream.address().port}` }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit');
  t.after(async () => { upstream.closeAllConnections(); upstream.close(); if (child.exitCode === null) child.kill(); await exited; await rm(directory, { recursive: true, force: true }); });
  const url = await new Promise((resolve, reject) => {
    child.stdout.on('data', (data) => { const match = String(data).match(/http:\/\/127\.0\.0\.1:\d+/); if (match) resolve(match[0]); });
    child.on('exit', (code) => reject(new Error(`Proxy exited: ${code}`)));
  });
  const controller = new AbortController();
  const response = await fetch(`${url}/v1/responses`, { method: 'POST', signal: controller.signal,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${readToken(directory)}` },
    body: JSON.stringify({ model: 'fixture', stream: true, input: [{ role: 'user', content: 'Hello' }] }) });
  await response.body.getReader().read();
  controller.abort();
  let timer;
  try { await Promise.race([upstreamClosed, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('upstream was not closed')), 3000); })]); }
  finally { clearTimeout(timer); }
  // A client cancel is not a proxy failure: nothing lands in proxy_errors.
  await new Promise((resolve) => setTimeout(resolve, 200));
  const db = new DatabaseSync(join(directory, 'evidence.db'), { readOnly: true });
  try { assert.equal(db.prepare('SELECT COUNT(*) AS n FROM proxy_errors').get().n, 0); } finally { db.close(); }
});
