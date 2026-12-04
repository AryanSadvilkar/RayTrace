import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { promisify } from 'node:util';
const execFileAsync = promisify(execFile);
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { createConnectorRegistry, validateConnector } from '../proxy/external-connector.mjs';
import { createGitHubConnector } from '../proxy/connectors/github.mjs';
import { createGitHubRelay, parseReceivePackCommands } from '../proxy/github-relay.mjs';
import { startSandboxBridge } from '../proxy/sandbox-bridge.mjs';
import { openEvidenceStore } from '../proxy/evidence-store.mjs';
import { readTraces } from '../proxy/trace-view.mjs';
import { buildSandboxGitConfig } from '../src/local-sandbox.mjs';

const BIN = fileURLToPath(new URL('../bin/raytrace.mjs', import.meta.url));
const SANDBOX_ID = 'rtp-0123456789abcdef0123456789abcdef';
const SHORT_PREFIX = '01234567';
const FORK_ID = 'rtf-fedcba9876543210fedcba9876543210';
const SANDBOX_TOKEN = 'sbx_tok_' + 'a'.repeat(40);
const SECRET_GH_TOKEN = 'ghp_superSecretHostTokenValue1234567890';
const SHA_A = '1111111111111111111111111111111111111111';
const SHA_B = '2222222222222222222222222222222222222222';
const SHA_ZERO = '0'.repeat(40);

function pktLine(text) {
  const payload = Buffer.from(text, 'utf8');
  const len = (payload.length + 4).toString(16).padStart(4, '0');
  return Buffer.concat([Buffer.from(len, 'ascii'), payload]);
}

function makeReceivePackBody(commands, { capabilities = 'report-status side-band-64k', gzip = false } = {}) {
  const parts = [];
  commands.forEach((cmd, idx) => {
    const base = `${cmd.oldSha} ${cmd.newSha} ${cmd.refName}`;
    const line = idx === 0 && capabilities ? `${base}\0${capabilities}\n` : `${base}\n`;
    parts.push(pktLine(line));
  });
  parts.push(Buffer.from('0000', 'ascii'));
  parts.push(Buffer.from('PACK\x00\x00\x00\x02\x00\x00\x00\x00', 'binary'));
  const raw = Buffer.concat(parts);
  return gzip ? gzipSync(raw) : raw;
}

async function startFakeUpstreamGitHub(t) {
  const requests = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      requests.push({
        method: req.method,
        url: req.url,
        headers: { ...req.headers },
        body,
      });

      if (req.url === '/acme/app.git/info/refs?service=git-upload-pack') {
        const refAd = Buffer.concat([
          pktLine('# service=git-upload-pack\n'),
          Buffer.from('0000', 'ascii'),
          pktLine(`${SHA_A} HEAD\0multi_ack thin-pack side-band-64k agent=git/2.40\n`),
          pktLine(`${SHA_A} refs/heads/main\n`),
          Buffer.from('0000', 'ascii'),
        ]);
        res.writeHead(200, { 'content-type': 'application/x-git-upload-pack-advertisement', connection: 'close' });
        res.end(refAd);
        return;
      }

      if (req.url === '/acme/app.git/info/refs?service=git-receive-pack') {
        const refAd = Buffer.concat([
          pktLine('# service=git-receive-pack\n'),
          Buffer.from('0000', 'ascii'),
          pktLine(`${SHA_A} refs/heads/main\0report-status delete-refs side-band-64k\n`),
          Buffer.from('0000', 'ascii'),
        ]);
        res.writeHead(200, { 'content-type': 'application/x-git-receive-pack-advertisement', connection: 'close' });
        res.end(refAd);
        return;
      }

      if (req.url === '/acme/app.git/git-upload-pack') {
        res.writeHead(200, { 'content-type': 'application/x-git-upload-pack-result', connection: 'close' });
        res.end(Buffer.concat([pktLine('NAK\n'), Buffer.from('PACK', 'ascii')]));
        return;
      }

      if (req.url === '/acme/app.git/git-receive-pack') {
        res.writeHead(200, { 'content-type': 'application/x-git-receive-pack-result', connection: 'close' });
        res.end(Buffer.concat([pktLine('unpack ok\n'), Buffer.from('0000', 'ascii')]));
        return;
      }

      if (req.url === '/repos/acme/app/pulls' && req.method === 'POST') {
        const parsed = JSON.parse(body.toString('utf8'));
        if (parsed.title === 'leak-test') {
          res.writeHead(422, { 'content-type': 'application/json', connection: 'close' });
          res.end(JSON.stringify({ message: `Auth failed with ${SECRET_GH_TOKEN}` }));
          return;
        }
        res.writeHead(201, { 'content-type': 'application/json', connection: 'close' });
        res.end(JSON.stringify({
          id: 99999,
          node_id: 'PR_secret_node',
          number: 42,
          html_url: 'https://github.com/acme/app/pull/42',
          url: 'https://api.github.com/repos/acme/app/pulls/42',
          state: 'open',
          title: parsed.title,
          head: { ref: parsed.head, label: `acme:${parsed.head}`, sha: SHA_B, user: { login: 'bot', private_email: 'x@y.z' } },
          base: { ref: parsed.base, label: `acme:${parsed.base}`, sha: SHA_A, user: { login: 'owner' } },
          _links: { self: { href: 'https://api.github.com/internal' } },
          body: parsed.body ?? '',
        }));
        return;
      }

      res.writeHead(404, { 'content-type': 'application/json', connection: 'close' });
      res.end(JSON.stringify({ message: 'Not Found' }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(resolve);
  }));
  return { server, requests, url: `http://127.0.0.1:${server.address().port}` };
}

function setupHarness(t, upstreamUrl, { repos = ['acme/app', { repo: 'acme/readonly', mode: 'read' }] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'raytrace-gh-relay-'));
  const dbPath = join(dir, 'evidence.db');
  const store = openEvidenceStore(dbPath);

  writeFileSync(join(dir, 'sandboxes.json'), JSON.stringify({
    [SANDBOX_ID]: {
      name: 'demo-box',
      root: dir,
      token: SANDBOX_TOKEN,
      created: new Date().toISOString(),
      repos,
    },
  }, null, 2));

  const bridge = startSandboxBridge({
    dataDir: dir,
    port: 0,
    ingest: async () => ({ status: 200, body: { size: 0 } }),
    store,
    resolveToken: async () => SECRET_GH_TOKEN,
    gitBaseUrl: upstreamUrl,
    apiBaseUrl: upstreamUrl,
  });

  t.after(async () => {
    bridge.closeAllConnections?.();
    if (bridge.listening) {
      await new Promise((resolve) => bridge.close(resolve));
    }
    try { store.close(); } catch { /* already closed */ }
    rmSync(dir, { recursive: true, force: true });
  });

  return { dir, store, bridge };
}

async function listenBridge(bridge) {
  if (!bridge.listening) {
    await new Promise((resolve) => bridge.once('listening', resolve));
  }
  return `http://127.0.0.1:${bridge.address().port}`;
}

function runCli(t, cwd, home, ...args) {
  const child = spawn(process.execPath, [BIN, ...args], {
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, RAYTRACE_HOME: home, RAYTRACE_NO_UPDATE_CHECK: '1', CI: '1' },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });
  return new Promise((resolve) => child.on('close', (code) => resolve({ code, stdout, stderr })));
}

test('external connector contract and GitHub connector redaction/validation', () => {
  const connector = createGitHubConnector({ resolveToken: async () => SECRET_GH_TOKEN });
  assert.equal(connector.id, 'github');
  assert.equal(connector.service, 'github');

  const registry = createConnectorRegistry([connector]);
  assert.equal(registry.get('github'), connector);
  assert.equal(registry.list().length, 1);
  assert.throws(() => validateConnector({ id: 'bad' }), /service/);

  const injectedGit = connector.injectAuth({
    'x-raytace-sandbox-token': SANDBOX_TOKEN,
    authorization: 'Bearer stale',
    'content-type': 'application/x-git-upload-pack-request',
  }, { token: SECRET_GH_TOKEN, mode: 'git' });
  assert.equal(injectedGit['x-raytace-sandbox-token'], undefined);
  assert.equal(
    injectedGit.authorization,
    `Basic ${Buffer.from(`x-access-token:${SECRET_GH_TOKEN}`).toString('base64')}`,
  );

  const redacted = connector.redactHeaders({
    authorization: `Bearer ${SECRET_GH_TOKEN}`,
    'x-raytace-sandbox-token': SANDBOX_TOKEN,
    'x-custom': `prefix ${SECRET_GH_TOKEN} suffix`,
  });
  assert.equal(redacted.authorization, '[REDACTED]');
  assert.equal(redacted['x-raytace-sandbox-token'], '[REDACTED]');
  assert.equal(redacted['x-custom'], 'prefix [REDACTED] suffix');
});

test('parseReceivePackCommands parses raw and gzip pkt-line commands and rejects malformed payloads', () => {
  const raw = makeReceivePackBody([
    { oldSha: SHA_A, newSha: SHA_B, refName: `refs/heads/raytrace/${SANDBOX_ID}/feature` },
    { oldSha: SHA_ZERO, newSha: SHA_B, refName: `refs/heads/raytrace/${SHORT_PREFIX}/work` },
  ]);
  const parsed = parseReceivePackCommands(raw);
  assert.equal(parsed.commands.length, 2);
  assert.deepEqual(parsed.refs, [
    `refs/heads/raytrace/${SANDBOX_ID}/feature`,
    `refs/heads/raytrace/${SHORT_PREFIX}/work`,
  ]);

  const gz = makeReceivePackBody([{ oldSha: SHA_A, newSha: SHA_B, refName: 'refs/heads/main' }], { gzip: true });
  assert.deepEqual(parseReceivePackCommands(gz, 'gzip').refs, ['refs/heads/main']);

  assert.throws(() => parseReceivePackCommands(Buffer.alloc(0)), /Empty/);
  assert.throws(() => parseReceivePackCommands(Buffer.from('zzzz', 'ascii')), /Malformed pkt-line/);
});

test('Git Smart HTTP relay forwards info/refs and upload-pack with host token and records evidence without leaking secrets', async (t) => {
  const upstream = await startFakeUpstreamGitHub(t);
  const { store, bridge } = setupHarness(t, upstream.url);
  const bridgeUrl = await listenBridge(bridge);

  const infoRes = await fetch(`${bridgeUrl}/raytace/github/acme/app.git/info/refs?service=git-upload-pack`, {
    headers: { 'x-raytace-sandbox-token': SANDBOX_TOKEN },
  });
  assert.equal(infoRes.status, 200);
  const infoText = await infoRes.text();
  assert.match(infoText, /# service=git-upload-pack/);
  assert.ok(!infoText.includes(SECRET_GH_TOKEN));

  const uploadBody = Buffer.concat([pktLine(`want ${SHA_A}\n`), Buffer.from('0000', 'ascii'), pktLine('done\n')]);
  const uploadRes = await fetch(`${bridgeUrl}/raytace/github/acme/app.git/git-upload-pack`, {
    method: 'POST',
    headers: {
      'x-raytace-sandbox-token': SANDBOX_TOKEN,
      'content-type': 'application/x-git-upload-pack-request',
    },
    body: uploadBody,
  });
  assert.equal(uploadRes.status, 200);
  await uploadRes.arrayBuffer();

  assert.equal(upstream.requests.length, 2);
  const expectedAuth = `Basic ${Buffer.from(`x-access-token:${SECRET_GH_TOKEN}`).toString('base64')}`;
  assert.equal(upstream.requests[0].headers.authorization, expectedAuth);
  assert.equal(upstream.requests[1].headers.authorization, expectedAuth);
  assert.equal(upstream.requests[0].headers['x-raytace-sandbox-token'], undefined);

  const events = store.externalAccessEvents({ sandboxId: SANDBOX_ID, order: 'asc' });
  assert.equal(events.length, 2);
  assert.equal(events[0].operation, 'info_refs');
  assert.equal(events[1].operation, 'fetch');
  assert.equal(events[1].repo, 'acme/app');
  assert.equal(events[1].allowed, true);
  assert.deepEqual(events[1].refs, [SHA_A]);
  assert.ok(!JSON.stringify(events).includes(SECRET_GH_TOKEN));
});

test('git-receive-pack policy allows work branches and rejects main, deletes, unattached, read-only, and Playground forks', async (t) => {
  const upstream = await startFakeUpstreamGitHub(t);
  const { store, bridge } = setupHarness(t, upstream.url);
  const bridgeUrl = await listenBridge(bridge);

  // Allowed: full sandboxId prefix and 8-char prefix
  for (const refName of [
    `refs/heads/raytrace/${SANDBOX_ID}/feature`,
    `refs/heads/raytrace/${SHORT_PREFIX}/work`,
  ]) {
    const res = await fetch(`${bridgeUrl}/raytace/github/acme/app.git/git-receive-pack`, {
      method: 'POST',
      headers: {
        'x-raytace-sandbox-token': SANDBOX_TOKEN,
        'content-type': 'application/x-git-receive-pack-request',
      },
      body: makeReceivePackBody([{ oldSha: SHA_A, newSha: SHA_B, refName }]),
    });
    assert.equal(res.status, 200, `expected 200 for ${refName}`);
    await res.arrayBuffer();
  }
  assert.equal(upstream.requests.length, 2);

  // Policy rejections (never reach upstream)
  const rejectedCases = [
    {
      name: 'push to main',
      repo: 'acme/app',
      headers: { 'x-raytace-sandbox-token': SANDBOX_TOKEN },
      body: makeReceivePackBody([{ oldSha: SHA_A, newSha: SHA_B, refName: 'refs/heads/main' }]),
      code: 'branch_policy_violation',
    },
    {
      name: 'ref deletion',
      repo: 'acme/app',
      headers: { 'x-raytace-sandbox-token': SANDBOX_TOKEN },
      body: makeReceivePackBody([{ oldSha: SHA_A, newSha: SHA_ZERO, refName: `refs/heads/raytrace/${SANDBOX_ID}/feature` }]),
      code: 'ref_deletion_blocked',
    },
    {
      name: 'push to another sandbox branch',
      repo: 'acme/app',
      headers: { 'x-raytace-sandbox-token': SANDBOX_TOKEN },
      body: makeReceivePackBody([{ oldSha: SHA_A, newSha: SHA_B, refName: 'refs/heads/raytrace/ffffffff/other' }]),
      code: 'branch_policy_violation',
    },
    {
      name: 'unattached repo',
      repo: 'acme/unattached',
      headers: { 'x-raytace-sandbox-token': SANDBOX_TOKEN },
      body: makeReceivePackBody([{ oldSha: SHA_A, newSha: SHA_B, refName: `refs/heads/raytrace/${SANDBOX_ID}/feature` }]),
      code: 'repo_not_attached',
    },
    {
      name: 'read-only repo',
      repo: 'acme/readonly',
      headers: { 'x-raytace-sandbox-token': SANDBOX_TOKEN },
      body: makeReceivePackBody([{ oldSha: SHA_A, newSha: SHA_B, refName: `refs/heads/raytrace/${SANDBOX_ID}/feature` }]),
      code: 'repo_read_only',
    },
    {
      name: 'Playground fork',
      repo: 'acme/app',
      headers: { 'x-raytace-sandbox-token': SANDBOX_TOKEN, 'x-raytace-fork-id': FORK_ID },
      body: makeReceivePackBody([{ oldSha: SHA_A, newSha: SHA_B, refName: `refs/heads/raytrace/${SANDBOX_ID}/feature` }]),
      code: 'playground_fork_blocked',
    },
  ];

  for (const tc of rejectedCases) {
    const res = await fetch(`${bridgeUrl}/raytace/github/${tc.repo}.git/git-receive-pack`, {
      method: 'POST',
      headers: { ...tc.headers, 'content-type': 'application/x-git-receive-pack-request' },
      body: tc.body,
    });
    assert.equal(res.status, 403, tc.name);
    const json = await res.json();
    assert.equal(json.code, tc.code, tc.name);
    assert.equal(json.allowed, false, tc.name);
    assert.ok(!JSON.stringify(json).includes(SECRET_GH_TOKEN));
  }

  // Upstream must not have received any of the rejected pushes
  assert.equal(upstream.requests.length, 2);

  const events = store.externalAccessEvents({ sandboxId: SANDBOX_ID, order: 'asc' });
  const blocked = events.filter((e) => !e.allowed);
  assert.equal(blocked.length, rejectedCases.length);
  assert.ok(blocked.every((e) => e.service === 'github' && e.operation === 'push' && typeof e.reason === 'string'));
  assert.ok(!JSON.stringify(events).includes(SECRET_GH_TOKEN));
});

test('narrow PR endpoint validates head branch, blocks forks, strips extra metadata, and redacts token errors', async (t) => {
  const upstream = await startFakeUpstreamGitHub(t);
  const { store, bridge } = setupHarness(t, upstream.url);
  const bridgeUrl = await listenBridge(bridge);

  // Blocked: non-work head branch
  const badHead = await fetch(`${bridgeUrl}/raytace/github/repos/acme/app/pulls`, {
    method: 'POST',
    headers: { 'x-raytace-sandbox-token': SANDBOX_TOKEN, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'PR', head: 'main', base: 'main' }),
  });
  assert.equal(badHead.status, 403);
  assert.equal((await badHead.json()).code, 'invalid_pr_head');

  // Blocked: cross-repo head with colon
  const crossFork = await fetch(`${bridgeUrl}/raytace/github/repos/acme/app/pulls`, {
    method: 'POST',
    headers: { 'x-raytace-sandbox-token': SANDBOX_TOKEN, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'PR', head: `attacker:raytrace/${SANDBOX_ID}/x`, base: 'main' }),
  });
  assert.equal(crossFork.status, 403);

  // Blocked: Playground fork
  const forkPr = await fetch(`${bridgeUrl}/raytace/github/repos/acme/app/pulls`, {
    method: 'POST',
    headers: {
      'x-raytace-sandbox-token': SANDBOX_TOKEN,
      'x-raytace-fork-id': FORK_ID,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ title: 'PR', head: `raytrace/${SANDBOX_ID}/fix`, base: 'main' }),
  });
  assert.equal(forkPr.status, 403);
  assert.equal((await forkPr.json()).code, 'playground_fork_blocked');

  // Allowed PR creation (also verifies non-allowlisted body fields are stripped and response metadata is narrowed)
  const okPr = await fetch(`${bridgeUrl}/raytace/github/repos/acme/app/pulls`, {
    method: 'POST',
    headers: { 'x-raytace-sandbox-token': SANDBOX_TOKEN, 'content-type': 'application/json' },
    body: JSON.stringify({
      title: 'Fix bug',
      head: `raytrace/${SANDBOX_ID}/fix`,
      base: 'main',
      body: 'Automated fix',
      extra_dangerous_field: 'ignored',
    }),
  });
  assert.equal(okPr.status, 201);
  const prJson = await okPr.json();
  assert.deepEqual(Object.keys(prJson).sort(), ['base', 'head', 'html_url', 'number', 'state', 'title']);
  assert.equal(prJson.number, 42);
  assert.equal(prJson.html_url, 'https://github.com/acme/app/pull/42');
  assert.equal(prJson.head.ref, `raytrace/${SANDBOX_ID}/fix`);
  assert.equal(prJson.head.user, undefined);
  assert.equal(upstream.requests.length, 1);
  assert.equal(upstream.requests[0].headers.authorization, `Bearer ${SECRET_GH_TOKEN}`);
  const sentBody = JSON.parse(upstream.requests[0].body.toString('utf8'));
  assert.equal(sentBody.extra_dangerous_field, undefined);

  // Upstream error containing token must be redacted in response & evidence
  const leakRes = await fetch(`${bridgeUrl}/raytace/github/acme/app/pulls`, {
    method: 'POST',
    headers: { 'x-raytace-sandbox-token': SANDBOX_TOKEN, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'leak-test', head: `raytrace/${SANDBOX_ID}/fix`, base: 'main' }),
  });
  assert.equal(leakRes.status, 422);
  const leakText = await leakRes.text();
  assert.ok(!leakText.includes(SECRET_GH_TOKEN));
  assert.match(leakText, /\[REDACTED\]/);

  const events = store.externalAccessEvents({ sandboxId: SANDBOX_ID, order: 'asc' });
  const created = events.find((e) => e.operation === 'create_pr' && e.prUrl);
  assert.equal(created.prUrl, 'https://github.com/acme/app/pull/42');
  assert.ok(!JSON.stringify(events).includes(SECRET_GH_TOKEN));
});

test('readTraces attaches externalAccess events to the matching sandbox session trace', async (t) => {
  const upstream = await startFakeUpstreamGitHub(t);
  const { store } = setupHarness(t, upstream.url);

  const now = Date.now();
  store.recordExternalAccess({
    sandboxId: SANDBOX_ID,
    service: 'github',
    operation: 'push',
    repo: 'acme/app',
    refs: ['refs/heads/main'],
    allowed: false,
    reason: 'Ref refs/heads/main is blocked by policy',
    httpStatus: 403,
    occurredAtMs: now,
  });

  const fakeDb = {
    exchangeRows: async () => [{
      span_id: 'span-1',
      trace_id: 'trace-1',
      session_id: SANDBOX_ID,
      provider: 'claude-code',
      timestamp: new Date(now - 500).toISOString(),
      completed_at: new Date(now + 500).toISOString(),
      promptTitle: 'Push branch',
      request: { payload: { model: 'claude-sonnet', input: [] } },
      response: { payload: { output: [] } },
    }],
    divergence: async () => [],
    descendants: async () => [],
    snapshotsForCalls: async () => new Map(),
    externalAccessForSandboxes: (ids) => store.externalAccessForSandboxes(ids),
  };

  const traces = await readTraces(fakeDb, { includeHistory: true });
  assert.equal(traces.length, 1);
  assert.equal(traces[0].externalAccess.length, 1);
  assert.equal(traces[0].externalAccess[0].service, 'github');
  assert.equal(traces[0].externalAccess[0].allowed, false);
  assert.equal(traces[0].externalAccess[0].repo, 'acme/app');
  assert.match(traces[0].externalAccess[0].reason, /blocked/);
});

test('buildSandboxGitConfig generates insteadOf rewrites and routes real git commands through the host relay', async (t) => {
  const upstream = await startFakeUpstreamGitHub(t);
  const { dir, store, bridge } = setupHarness(t, upstream.url);
  const bridgeUrl = await listenBridge(bridge);
  const relayBaseUrl = `${bridgeUrl}/raytace/github`;

  assert.equal(buildSandboxGitConfig({ relayBaseUrl, token: SANDBOX_TOKEN, repos: [] }), '');

  const gitconfig = buildSandboxGitConfig({
    relayBaseUrl,
    token: SANDBOX_TOKEN,
    repos: ['acme/app'],
  });
  assert.match(gitconfig, new RegExp(`\\[url "${relayBaseUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/"\\]`));
  assert.match(gitconfig, /insteadOf = https:\/\/github\.com\//);
  assert.match(gitconfig, /insteadOf = git@github\.com:/);

  const globalCfgPath = join(dir, 'etc-gitconfig');
  writeFileSync(globalCfgPath, gitconfig);

  const cleanEnv = { ...process.env };
  delete cleanEnv.http_proxy;
  delete cleanEnv.https_proxy;
  delete cleanEnv.HTTP_PROXY;
  delete cleanEnv.HTTPS_PROXY;
  const { stdout: out } = await execFileAsync('git', ['ls-remote', 'https://github.com/acme/app.git'], {
    encoding: 'utf8',
    timeout: 5000,
    env: {
      ...cleanEnv,
      NO_PROXY: '127.0.0.1,localhost',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: globalCfgPath,
      GIT_TERMINAL_PROMPT: '0',
    },
  });
  assert.match(out, new RegExp(`${SHA_A}\\s+refs/heads/main`));
  assert.equal(upstream.requests.length, 1);
  assert.equal(
    upstream.requests[0].headers.authorization,
    `Basic ${Buffer.from(`x-access-token:${SECRET_GH_TOKEN}`).toString('base64')}`,
  );
  const events = store.externalAccessEvents({ sandboxId: SANDBOX_ID });
  assert.equal(events.length, 1);
  assert.equal(events[0].repo, 'acme/app');
});

test('local CLI sandbox repos --add / --remove and --local --connect parity', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'raytrace-local-repos-cli-'));
  const repoDir = mkdtempSync(join(tmpdir(), 'raytrace-local-repo-src-'));
  t.after(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  });

  const gitEnv = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@example.invalid',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@example.invalid',
  };
  execFileSync('git', ['-C', repoDir, '-c', 'init.defaultBranch=main', 'init', '-q'], { env: gitEnv });
  writeFileSync(join(repoDir, 'index.js'), 'export const x = 1;\n');
  execFileSync('git', ['-C', repoDir, 'add', '.'], { env: gitEnv });
  execFileSync('git', ['-C', repoDir, 'commit', '-qm', 'init'], { env: gitEnv });

  writeFileSync(join(home, 'sandboxes.json'), JSON.stringify({
    [SANDBOX_ID]: {
      name: 'my-local-box',
      root: repoDir,
      token: SANDBOX_TOKEN,
      created: new Date().toISOString(),
    },
  }, null, 2));

  const addRes = await runCli(t, repoDir, home, 'sandbox', 'repos', 'my-local-box', '--add', 'acme/app', '--add', 'acme/docs:read');
  assert.equal(addRes.code, 0, addRes.stderr);
  assert.match(addRes.stdout, /GitHub repositories rtp-01234567/);
  assert.match(addRes.stdout, /acme\/app/);
  assert.match(addRes.stdout, /acme\/docs\s+\(read-only\)/);
  assert.match(addRes.stdout, /Agents in it push only to raytrace\/01234567\/<branch>/);

  const storedAfterAdd = JSON.parse(readFileSync(join(home, 'sandboxes.json'), 'utf8'));
  assert.deepEqual(storedAfterAdd[SANDBOX_ID].repos, [
    { repo: 'acme/app', mode: 'write' },
    { repo: 'acme/docs', mode: 'read' },
  ]);

  const removeRes = await runCli(t, repoDir, home, 'sandbox', 'repos', 'my-local-box', '--remove', 'acme/docs');
  assert.equal(removeRes.code, 0, removeRes.stderr);
  const storedAfterRemove = JSON.parse(readFileSync(join(home, 'sandboxes.json'), 'utf8'));
  assert.deepEqual(storedAfterRemove[SANDBOX_ID].repos, ['acme/app']);

  // `sandbox create --local --connect` validates GitHub origin before Lima preflight (no longer refuses with "cloud sandboxes only")
  const noOriginRes = await runCli(t, repoDir, home, 'sandbox', 'create', '--local', '--connect');
  assert.equal(noOriginRes.code, 1);
  assert.doesNotMatch(noOriginRes.stderr, /cloud sandboxes only/);
  assert.match(noOriginRes.stderr, /origin is not on GitHub/);

  // Explicit --repo passes GitHub validation and reaches local preflight/Lima check cleanly
  const withRepoRes = await runCli(t, repoDir, home, 'sandbox', 'create', '--local', '--connect', '--repo', 'acme/app');
  assert.equal(withRepoRes.code, 1);
  assert.doesNotMatch(withRepoRes.stderr, /cloud sandboxes only/);
  assert.doesNotMatch(withRepoRes.stderr, /Not a GitHub repository/);
});
