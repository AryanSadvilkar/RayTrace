import { loadEnvFile } from 'node:process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { providerConfig } from './providers.mjs';
import { geminiArgs, geminiEnv, geminiSessionHeaders } from './gemini-config.mjs';

try { loadEnvFile(); } catch (error) { if (error.code !== 'ENOENT') throw error; }
const config = providerConfig();
const port = process.env.RAYTACE_PORT || '8797';
const upstreamProxy = `http://127.0.0.1:${port}`;
const sessionId = randomUUID();
const sessionStartedAt = new Date().toISOString();
const sessionHeaders = geminiSessionHeaders({ sessionId, sessionStartedAt });

// Lightweight loopback relay that stamps RayTrace session headers onto every
// Gemini API request before forwarding to the local RayTrace proxy.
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
    res.end(JSON.stringify({ error: `RayTrace Gemini relay failed: ${error.message}` }));
  }
});

relay.listen(0, '127.0.0.1');
await once(relay, 'listening');
const relayBase = `http://127.0.0.1:${relay.address().port}`;

const child = spawn('gemini', geminiArgs(config, process.argv.slice(2)), {
  stdio: 'inherit',
  env: geminiEnv(config, { port, baseUrl: relayBase, sessionId, sessionStartedAt }),
});
child.on('error', (error) => {
  relay.close();
  console.error(`Could not launch Gemini CLI: ${error.message}`);
  process.exitCode = 1;
});
child.on('exit', (code, signal) => {
  relay.close();
  if (signal) process.kill(process.pid, signal);
  else process.exitCode = code ?? 1;
});
