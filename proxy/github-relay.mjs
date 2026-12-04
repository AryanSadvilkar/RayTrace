/**
 * Host-side Git Smart HTTP & narrow GitHub PR relay for local sandboxes.
 *
 * Runs behind `proxy/sandbox-bridge.mjs` so containers inside the Lima VM reach
 * it over the existing bridge port without exposing GitHub credentials inside
 * the sandbox.
 */
import { gunzipSync } from 'node:zlib';
import { createGitHubConnector, validGitHubRepoName } from './connectors/github.mjs';

const DEFAULT_MAX_BODY = 64 * 1024 * 1024;
const MAX_PR_BODY = 256 * 1024;
const SHA_HEX = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;

const SAFE_RESPONSE_HEADERS = new Set([
  'content-type',
  'cache-control',
  'pragma',
  'expires',
  'etag',
  'x-git-protocol',
]);

function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        const err = new Error('Request too large.');
        err.status = 413;
        reject(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!settled) {
        settled = true;
        resolve(Buffer.concat(chunks));
      }
    });
    req.on('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
  });
}

function maybeGunzip(buffer, contentEncoding, maxBytes = DEFAULT_MAX_BODY) {
  const enc = String(contentEncoding ?? '').toLowerCase();
  if (!enc.includes('gzip')) return buffer;
  return gunzipSync(buffer, { maxOutputLength: maxBytes });
}

/**
 * Parses `git-receive-pack` pkt-line ref-update commands up to the first `0000`
 * flush packet. Handles raw or gzip-compressed request bodies.
 */
export function parseReceivePackCommands(body, contentEncoding = '') {
  const raw = Buffer.isBuffer(body) ? body : Buffer.from(body || '');
  let buf;
  try {
    buf = maybeGunzip(raw, contentEncoding);
  } catch {
    throw Object.assign(new Error('Invalid gzip git-receive-pack payload.'), { status: 400 });
  }
  if (!buf.length) {
    throw Object.assign(new Error('Empty git-receive-pack payload.'), { status: 400 });
  }

  const commands = [];
  let offset = 0;
  let sawFlush = false;

  while (offset + 4 <= buf.length) {
    const lenHex = buf.subarray(offset, offset + 4).toString('ascii');
    if (lenHex === '0000') {
      sawFlush = true;
      break;
    }
    if (!/^[0-9a-f]{4}$/i.test(lenHex)) {
      throw Object.assign(new Error('Malformed pkt-line length in git-receive-pack request.'), { status: 400 });
    }
    const len = parseInt(lenHex, 16);
    if (len < 4 || offset + len > buf.length) {
      throw Object.assign(new Error('Truncated or invalid pkt-line in git-receive-pack request.'), { status: 400 });
    }
    const payload = buf.subarray(offset + 4, offset + len);
    const nulIdx = payload.indexOf(0);
    const lineBuf = nulIdx >= 0 ? payload.subarray(0, nulIdx) : payload;
    const line = lineBuf.toString('utf8').replace(/\r?\n$/, '');
    const parts = line.split(' ');
    if (parts.length !== 3 || !SHA_HEX.test(parts[0]) || !SHA_HEX.test(parts[1]) || !parts[2]) {
      throw Object.assign(new Error('Malformed ref-update command in git-receive-pack request.'), { status: 400 });
    }
    commands.push({ oldSha: parts[0].toLowerCase(), newSha: parts[1].toLowerCase(), refName: parts[2] });
    offset += len;
  }

  if (!sawFlush) {
    throw Object.assign(new Error('Missing flush-pkt in git-receive-pack request.'), { status: 400 });
  }

  return {
    commands,
    refs: commands.map((cmd) => cmd.refName),
  };
}

/** Best-effort extraction of requested SHAs/refs from a `git-upload-pack` body for evidence. */
export function parseUploadPackRefs(body, contentEncoding = '') {
  try {
    const raw = Buffer.isBuffer(body) ? body : Buffer.from(body || '');
    const buf = maybeGunzip(raw, contentEncoding);
    const wants = [];
    let offset = 0;
    while (offset + 4 <= buf.length && wants.length < 50) {
      const lenHex = buf.subarray(offset, offset + 4).toString('ascii');
      if (lenHex === '0000' || lenHex === '0001' || lenHex === '0002') {
        offset += 4;
        continue;
      }
      if (!/^[0-9a-f]{4}$/i.test(lenHex)) break;
      const len = parseInt(lenHex, 16);
      if (len < 4 || offset + len > buf.length) break;
      const line = buf.subarray(offset + 4, offset + len).toString('utf8').replace(/\r?\n$/, '').split('\0')[0];
      const match = /^want\s+([0-9a-f]{40,64})/i.exec(line);
      if (match) wants.push(match[1].toLowerCase());
      offset += len;
    }
    return [...new Set(wants)];
  } catch {
    return [];
  }
}

function sanitizePullRequest(data, fallbackHead, fallbackBase) {
  const head = typeof data?.head === 'string'
    ? data.head
    : data?.head && typeof data.head === 'object'
      ? {
          ref: data.head.ref ?? fallbackHead,
          ...(data.head.label ? { label: data.head.label } : {}),
          ...(data.head.sha ? { sha: data.head.sha } : {}),
        }
      : fallbackHead;
  const base = typeof data?.base === 'string'
    ? data.base
    : data?.base && typeof data.base === 'object'
      ? {
          ref: data.base.ref ?? fallbackBase,
          ...(data.base.label ? { label: data.base.label } : {}),
          ...(data.base.sha ? { sha: data.base.sha } : {}),
        }
      : fallbackBase;
  return {
    number: data?.number ?? null,
    html_url: data?.html_url ?? null,
    state: data?.state ?? null,
    title: data?.title ?? null,
    head,
    base,
  };
}

function copySafeHeaders(headers) {
  const out = {};
  if (!headers) return out;
  for (const [key, value] of headers.entries()) {
    if (SAFE_RESPONSE_HEADERS.has(key.toLowerCase())) {
      out[key.toLowerCase()] = value;
    }
  }
  return out;
}

/**
 * Creates the host-side GitHub relay handler for Git Smart HTTP and narrow PR creation.
 */
export function createGitHubRelay({
  connector = null,
  resolveToken = undefined,
  store = null,
  fetchImpl = globalThis.fetch,
  gitBaseUrl = process.env.RAYTRACE_GITHUB_GIT_URL || 'https://github.com',
  apiBaseUrl = process.env.RAYTRACE_GITHUB_API_URL || 'https://api.github.com',
  basePath = '/raytace/github',
  maxBodyBytes = DEFAULT_MAX_BODY,
} = {}) {
  const github = connector ?? createGitHubConnector({ resolveToken });
  const normalizedBase = basePath.replace(/\/+$/, '');
  const gitUpstreamBase = String(gitBaseUrl).replace(/\/+$/, '');
  const apiUpstreamBase = String(apiBaseUrl).replace(/\/+$/, '');

  function json(res, status, body) {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  }

  function record(event) {
    try {
      return github.recordEvidence(store, event);
    } catch {
      return null;
    }
  }

  function matchRoute(method, pathname) {
    if (!pathname.startsWith(`${normalizedBase}/`)) return null;
    const sub = pathname.slice(normalizedBase.length);

    const prMatch = /^\/(?:repos\/)?([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100})\/pulls$/.exec(sub);
    if (prMatch && method === 'POST') {
      return { kind: 'pulls', owner: prMatch[1], name: prMatch[2] };
    }

    const infoMatch = /^\/([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?\/info\/refs$/.exec(sub);
    if (infoMatch && method === 'GET') {
      return { kind: 'info_refs', owner: infoMatch[1], name: infoMatch[2] };
    }

    const packMatch = /^\/([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?\/(git-upload-pack|git-receive-pack)$/.exec(sub);
    if (packMatch && method === 'POST') {
      return { kind: packMatch[3], owner: packMatch[1], name: packMatch[2] };
    }

    return { kind: 'unknown' };
  }

  async function requireToken(res, { sandboxId, operation, repo, refs = [] }) {
    const token = await github.resolveToken({ sandboxId, operation, repo });
    if (token) return token;
    const reason = 'GitHub authentication is not configured on the host. Run "gh auth login" or set GH_TOKEN.';
    record({ sandboxId, sessionId: sandboxId, operation, repo, refs, allowed: false, reason, httpStatus: 503 });
    json(res, 503, { error: reason, code: 'github_auth_missing' });
    return null;
  }

  async function handleRequest(req, res, sandboxContext = {}) {
    const { sandboxId = null, isFork = false, repos = [] } = sandboxContext;
    const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
    const route = matchRoute(req.method, urlObj.pathname);
    if (!route) return false;
    if (route.kind === 'unknown') {
      json(res, 404, { error: 'Unknown GitHub relay endpoint.' });
      return true;
    }

    const repo = validGitHubRepoName(`${route.owner}/${route.name}`);
    if (!repo) {
      json(res, 400, { error: 'Invalid GitHub repository.' });
      return true;
    }

    if (route.kind === 'info_refs') {
      const service = urlObj.searchParams.get('service');
      if (service !== 'git-upload-pack' && service !== 'git-receive-pack') {
        const reason = 'Unsupported or missing git service (dumb HTTP is disabled).';
        record({ sandboxId, sessionId: sandboxId, operation: 'info_refs', repo, refs: [], allowed: false, reason, httpStatus: 400 });
        json(res, 400, { error: reason });
        return true;
      }
      const validation = github.validateRequest({ sandboxId, isFork, repos, operation: 'info_refs', service, repo, refs: [] });
      if (!validation.allowed) {
        record({
          sandboxId,
          sessionId: sandboxId,
          operation: service === 'git-receive-pack' ? 'push' : 'fetch',
          repo: validation.repo ?? repo,
          refs: [],
          allowed: false,
          reason: validation.reason,
          httpStatus: validation.status,
        });
        json(res, validation.status, { error: validation.reason, code: validation.code, allowed: false });
        return true;
      }
      const token = await requireToken(res, { sandboxId, operation: 'info_refs', repo: validation.repo });
      if (!token) return true;

      try {
        const upstreamUrl = `${gitUpstreamBase}/${validation.repo}.git/info/refs?service=${encodeURIComponent(service)}`;
        const upstreamHeaders = github.injectAuth(req.headers, { token, mode: 'git' });
        const upstreamRes = await fetchImpl(upstreamUrl, { method: 'GET', headers: upstreamHeaders });
        const payload = Buffer.from(await upstreamRes.arrayBuffer());
        record({
          sandboxId,
          sessionId: sandboxId,
          operation: 'info_refs',
          repo: validation.repo,
          refs: [service],
          allowed: true,
          httpStatus: upstreamRes.status,
          reason: upstreamRes.ok ? null : `Upstream GitHub returned HTTP ${upstreamRes.status}`,
        });
        res.writeHead(upstreamRes.status, {
          ...copySafeHeaders(upstreamRes.headers),
          'cache-control': 'no-store',
        });
        res.end(payload);
      } catch (error) {
        const safeMsg = github.redactText(error?.message || 'Upstream GitHub request failed.');
        record({ sandboxId, sessionId: sandboxId, operation: 'info_refs', repo: validation.repo, refs: [service], allowed: true, reason: safeMsg, httpStatus: 502 });
        json(res, 502, { error: `GitHub upstream error: ${safeMsg}` });
      }
      return true;
    }

    if (route.kind === 'git-upload-pack') {
      let body;
      try {
        body = await readBody(req, maxBodyBytes);
      } catch (error) {
        json(res, error.status || 400, { error: github.redactText(error.message) });
        return true;
      }
      const refs = parseUploadPackRefs(body, req.headers['content-encoding']);
      const validation = github.validateRequest({ sandboxId, isFork, repos, operation: 'fetch', repo, refs });
      if (!validation.allowed) {
        record({ sandboxId, sessionId: sandboxId, operation: 'fetch', repo: validation.repo ?? repo, refs, allowed: false, reason: validation.reason, httpStatus: validation.status });
        json(res, validation.status, { error: validation.reason, code: validation.code, allowed: false });
        return true;
      }
      const token = await requireToken(res, { sandboxId, operation: 'fetch', repo: validation.repo, refs });
      if (!token) return true;

      try {
        const upstreamUrl = `${gitUpstreamBase}/${validation.repo}.git/git-upload-pack`;
        const upstreamHeaders = github.injectAuth(req.headers, { token, mode: 'git' });
        const upstreamRes = await fetchImpl(upstreamUrl, { method: 'POST', headers: upstreamHeaders, body });
        const payload = Buffer.from(await upstreamRes.arrayBuffer());
        record({
          sandboxId,
          sessionId: sandboxId,
          operation: 'fetch',
          repo: validation.repo,
          refs,
          allowed: true,
          httpStatus: upstreamRes.status,
          reason: upstreamRes.ok ? null : `Upstream GitHub returned HTTP ${upstreamRes.status}`,
        });
        res.writeHead(upstreamRes.status, {
          ...copySafeHeaders(upstreamRes.headers),
          'cache-control': 'no-store',
        });
        res.end(payload);
      } catch (error) {
        const safeMsg = github.redactText(error?.message || 'Upstream GitHub request failed.');
        record({ sandboxId, sessionId: sandboxId, operation: 'fetch', repo: validation.repo, refs, allowed: true, reason: safeMsg, httpStatus: 502 });
        json(res, 502, { error: `GitHub upstream error: ${safeMsg}` });
      }
      return true;
    }

    if (route.kind === 'git-receive-pack') {
      let body;
      try {
        body = await readBody(req, maxBodyBytes);
      } catch (error) {
        json(res, error.status || 400, { error: github.redactText(error.message) });
        return true;
      }
      let parsed;
      try {
        parsed = parseReceivePackCommands(body, req.headers['content-encoding']);
      } catch (error) {
        const reason = github.redactText(error.message);
        record({ sandboxId, sessionId: sandboxId, operation: 'push', repo, refs: [], allowed: false, reason, httpStatus: error.status || 400 });
        json(res, error.status || 400, { error: reason, allowed: false });
        return true;
      }
      const validation = github.validateRequest({
        sandboxId,
        isFork,
        repos,
        operation: 'push',
        repo,
        commands: parsed.commands,
        refs: parsed.refs,
      });
      if (!validation.allowed) {
        record({
          sandboxId,
          sessionId: sandboxId,
          operation: 'push',
          repo: validation.repo ?? repo,
          refs: validation.refs,
          allowed: false,
          reason: validation.reason,
          httpStatus: validation.status,
        });
        json(res, validation.status, {
          error: validation.reason,
          code: validation.code,
          allowed: false,
          repo: validation.repo ?? repo,
          refs: validation.refs,
        });
        return true;
      }
      const token = await requireToken(res, { sandboxId, operation: 'push', repo: validation.repo, refs: validation.refs });
      if (!token) return true;

      try {
        const upstreamUrl = `${gitUpstreamBase}/${validation.repo}.git/git-receive-pack`;
        const upstreamHeaders = github.injectAuth(req.headers, { token, mode: 'git' });
        const upstreamRes = await fetchImpl(upstreamUrl, { method: 'POST', headers: upstreamHeaders, body });
        const payload = Buffer.from(await upstreamRes.arrayBuffer());
        record({
          sandboxId,
          sessionId: sandboxId,
          operation: 'push',
          repo: validation.repo,
          refs: validation.refs,
          allowed: true,
          httpStatus: upstreamRes.status,
          reason: upstreamRes.ok ? null : `Upstream GitHub returned HTTP ${upstreamRes.status}`,
        });
        res.writeHead(upstreamRes.status, {
          ...copySafeHeaders(upstreamRes.headers),
          'cache-control': 'no-store',
        });
        res.end(payload);
      } catch (error) {
        const safeMsg = github.redactText(error?.message || 'Upstream GitHub request failed.');
        record({ sandboxId, sessionId: sandboxId, operation: 'push', repo: validation.repo, refs: validation.refs, allowed: true, reason: safeMsg, httpStatus: 502 });
        json(res, 502, { error: `GitHub upstream error: ${safeMsg}` });
      }
      return true;
    }

    if (route.kind === 'pulls') {
      let bodyBuf;
      try {
        bodyBuf = await readBody(req, MAX_PR_BODY);
      } catch (error) {
        json(res, error.status || 400, { error: github.redactText(error.message) });
        return true;
      }
      let input;
      try {
        input = JSON.parse(bodyBuf.toString('utf8') || '{}');
      } catch {
        json(res, 400, { error: 'Invalid JSON body.' });
        return true;
      }
      const validation = github.validateRequest({
        sandboxId,
        isFork,
        repos,
        operation: 'create_pr',
        repo,
        head: input?.head,
        base: input?.base,
        title: input?.title,
      });
      if (!validation.allowed) {
        record({
          sandboxId,
          sessionId: sandboxId,
          operation: 'create_pr',
          repo: validation.repo ?? repo,
          refs: validation.refs,
          allowed: false,
          reason: validation.reason,
          httpStatus: validation.status,
        });
        json(res, validation.status, { error: validation.reason, code: validation.code, allowed: false });
        return true;
      }
      const token = await requireToken(res, { sandboxId, operation: 'create_pr', repo: validation.repo, refs: validation.refs });
      if (!token) return true;

      const payload = {
        title: input.title.trim(),
        head: input.head.trim(),
        base: input.base.trim(),
        ...(typeof input.body === 'string' ? { body: input.body } : {}),
        ...(typeof input.draft === 'boolean' ? { draft: input.draft } : {}),
        ...(typeof input.maintainer_can_modify === 'boolean' ? { maintainer_can_modify: input.maintainer_can_modify } : {}),
      };

      try {
        const upstreamUrl = `${apiUpstreamBase}/repos/${validation.repo}/pulls`;
        const upstreamHeaders = github.injectAuth({ 'content-type': 'application/json' }, { token, mode: 'api' });
        const upstreamRes = await fetchImpl(upstreamUrl, {
          method: 'POST',
          headers: upstreamHeaders,
          body: JSON.stringify(payload),
        });
        const rawText = await upstreamRes.text();
        let data = {};
        try { data = JSON.parse(rawText || '{}'); } catch { data = {}; }

        if (!upstreamRes.ok) {
          const safeError = github.redactText(data?.message || rawText || `GitHub API returned HTTP ${upstreamRes.status}`);
          record({
            sandboxId,
            sessionId: sandboxId,
            operation: 'create_pr',
            repo: validation.repo,
            refs: validation.refs,
            allowed: true,
            reason: safeError,
            httpStatus: upstreamRes.status,
          });
          json(res, upstreamRes.status, { error: safeError });
          return true;
        }

        const safePr = sanitizePullRequest(data, payload.head, payload.base);
        record({
          sandboxId,
          sessionId: sandboxId,
          operation: 'create_pr',
          repo: validation.repo,
          refs: validation.refs,
          allowed: true,
          prUrl: safePr.html_url,
          httpStatus: upstreamRes.status,
        });
        json(res, upstreamRes.status, safePr);
      } catch (error) {
        const safeMsg = github.redactText(error?.message || 'GitHub API request failed.');
        record({ sandboxId, sessionId: sandboxId, operation: 'create_pr', repo: validation.repo, refs: validation.refs, allowed: true, reason: safeMsg, httpStatus: 502 });
        json(res, 502, { error: `GitHub API error: ${safeMsg}` });
      }
      return true;
    }

    return false;
  }

  return {
    connector: github,
    basePath: normalizedBase,
    handleRequest,
  };
}
