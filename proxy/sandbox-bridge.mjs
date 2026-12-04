/**
 * The sandbox bridge: where a local sandbox's Claude Code hook
 * (worker/sandbox/claude-hook.mjs) sends its transcript, and where its git
 * and narrow PR requests route through the host GitHub relay
 * (proxy/github-relay.mjs). A sandbox in the Lima VM reaches this machine's
 * loopback at 192.168.5.2, and the VM's firewall (worker/sandbox/network.py)
 * lets it reach this one port and no other, so it listens on 127.0.0.1 only.
 *
 * Each request carries the sandbox's token (set at create, kept in
 * ~/.raytrace/sandboxes.json), which names the sandbox and its attached repos.
 */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createGitHubRelay } from './github-relay.mjs';

const MAX_BODY = 4_500_000;

function extractSandboxToken(headers = {}) {
  const direct = headers['x-raytace-sandbox-token'] || headers['x-raytrace-sandbox-token'];
  if (typeof direct === 'string' && direct.trim()) return direct.trim();
  const auth = headers.authorization;
  if (typeof auth !== 'string') return null;
  const bearer = /^Bearer\s+(.+)$/i.exec(auth);
  if (bearer) return bearer[1].trim();
  const basic = /^Basic\s+(.+)$/i.exec(auth);
  if (basic) {
    try {
      const decoded = Buffer.from(basic[1].trim(), 'base64').toString('utf8');
      const idx = decoded.indexOf(':');
      if (idx >= 0) {
        const user = decoded.slice(0, idx);
        const pass = decoded.slice(idx + 1);
        return pass || user || null;
      }
      return decoded || null;
    } catch {
      return null;
    }
  }
  return null;
}

export function startSandboxBridge({
  dataDir,
  port,
  ingest,
  store = null,
  githubRelay = null,
  resolveToken = undefined,
  gitBaseUrl = undefined,
  apiBaseUrl = undefined,
  fetchImpl = undefined,
  isForkSandbox = null,
  listen = true,
} = {}) {
  const relay = githubRelay ?? createGitHubRelay({
    store,
    resolveToken,
    gitBaseUrl,
    apiBaseUrl,
    fetchImpl,
  });

  async function resolveSandbox(token) {
    if (typeof token !== 'string' || token.length < 40) return null;
    try {
      const boxes = JSON.parse(await readFile(join(dataDir, 'sandboxes.json'), 'utf8'));
      const id = Object.keys(boxes).find((key) => boxes[key]?.token === token) ?? null;
      return id ? { id, box: boxes[id] } : null;
    } catch {
      return null;
    }
  }

  async function sandboxContextFor(req) {
    const token = extractSandboxToken(req.headers);
    const resolved = await resolveSandbox(token);
    if (!resolved) return null;
    const { id, box } = resolved;
    const forkHeader = req.headers['x-raytace-fork-id'] || req.headers['x-raytrace-fork-id'];
    const sandboxHeader = req.headers['x-raytace-sandbox-id'];
    const isFork = Boolean(
      box?.isFork
      || box?.fork_of
      || /^rtf-/.test(id)
      || (typeof forkHeader === 'string' && forkHeader.trim())
      || (typeof sandboxHeader === 'string' && /^rtf-/.test(sandboxHeader.trim()))
      || (isForkSandbox && await isForkSandbox(id, req)),
    );
    return {
      sandboxId: id,
      isFork,
      forkId: typeof forkHeader === 'string' && forkHeader.trim() ? forkHeader.trim() : (box?.fork_of ?? null),
      repos: Array.isArray(box?.repos) ? box.repos : [],
    };
  }

  const server = createServer(async (req, res) => {
    const json = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;

    if (req.method === 'GET' && pathname === '/raytace/identity') {
      return json(200, { service: 'raytrace-bridge', version: 2, connectors: ['github'] });
    }

    if (pathname.startsWith(`${relay.basePath}/`)) {
      const ctx = await sandboxContextFor(req);
      if (!ctx) return json(403, { error: 'Unknown sandbox token.' });
      await relay.handleRequest(req, res, ctx);
      return;
    }

    if (req.method !== 'POST' || pathname !== '/raytace/ingest/claude-code') return json(404, { error: 'Unknown endpoint.' });
    const resolved = await resolveSandbox(extractSandboxToken(req.headers));
    if (!resolved) return json(403, { error: 'Unknown sandbox token.' });
    const sandbox = resolved.id;
    const chunks = []; let size = 0;
    for await (const part of req) { size += part.length; if (size > MAX_BODY) return json(413, { error: 'Request too large.' }); chunks.push(part); }
    let note;
    try { note = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return json(400, { error: 'Invalid JSON.' }); }
    try {
      const { status, body } = await ingest(sandbox, note);
      json(status, body);
    } catch (error) { json(500, { error: error.message }); }
  });
  server.githubRelay = relay;
  if (listen) {
    server.on('error', (error) => console.error(`Sandbox bridge on :${port} did not start: ${error.message}. Local sandboxes' Claude Code sessions will not reach the dashboard.`));
    server.listen(port, '127.0.0.1', () => console.log(`Sandbox bridge listening on http://127.0.0.1:${server.address().port}`));
  }
  return server;
}
