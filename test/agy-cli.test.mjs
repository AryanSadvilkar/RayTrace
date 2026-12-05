import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { AGENTS, normalizeAgent } from '../src/agents.mjs';
import { validateAgent } from '../src/sandbox.mjs';
import { formatTraceJson, formatTraceMarkdown } from '../src/export.mjs';
import { formatReport, redactSecrets, summarize } from '../src/report.mjs';
import {
  AGY_SANDBOX_COMMAND,
  agyArgs,
  agyEnv,
  agySessionHeaders,
  hasAgyGeminiProviderConfigured,
} from '../proxy/gemini-config.mjs';
import {
  AGY_TOOL_MAP,
  exchangesFromAgySession,
  isAgyExchange,
  isAgyRequest,
  isGeminiRequest,
  normalizeGeminiExchange,
  normalizeGeminiToolArgs,
  normalizeGeminiToolCall,
  normalizeGeminiToolName,
} from '../proxy/gemini-adapter.mjs';
import { openEvidenceStore } from '../proxy/evidence-store.mjs';
import { attributeLateProcesses } from '../proxy/runtime-attribution.mjs';
import { readTraces } from '../proxy/trace-view.mjs';
import { callKind, nativeFileOperation } from '../proxy/tool-metadata.mjs';
import { callCategory } from '../proxy/call-category.mjs';
import { proposedCommand } from '../proxy/experiment-engine.mjs';
import { providerConfig, routeRequest } from '../proxy/providers.mjs';
import { readToken } from '../proxy/local-token.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CLI = fileURLToPath(new URL('../bin/raytrace.mjs', import.meta.url));
const FIXTURE_PATH = fileURLToPath(new URL('./fixtures/agy-session.json', import.meta.url));
const NS = (ms) => String(BigInt(ms) * 1_000_000n);

function runCli(t, args) {
  const home = mkdtempSync(join(tmpdir(), 'raytrace-agy-cli-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    timeout: 10_000,
    env: { ...process.env, RAYTRACE_HOME: home, RAYTRACE_NO_UPDATE_CHECK: '1' },
  });
}

test('CLI flags, agent registry, and alias normalization support agy, antigravity, and antigravity-cli', (t) => {
  assert.equal(AGENTS.agy.name, 'Antigravity CLI');
  assert.equal(AGENTS.agy.command, 'agy --dangerously-skip-permissions');
  assert.equal(AGY_SANDBOX_COMMAND, 'agy --dangerously-skip-permissions');
  assert.equal(normalizeAgent('agy'), 'agy');
  assert.equal(normalizeAgent('antigravity'), 'agy');
  assert.equal(normalizeAgent('ANTIGRAVITY-CLI'), 'agy');
  assert.equal(validateAgent('agy'), 'agy');
  assert.equal(validateAgent('antigravity'), 'agy');
  assert.equal(validateAgent('antigravity-cli'), 'agy');

  const help = runCli(t, ['help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--agent claude\|codex\|gemini\|agy/);
  assert.match(help.stdout, /--claude\|--codex\|--gemini\|--agy/);
  assert.match(help.stdout, /raytrace agy \[args\.\.\.\]/);

  const conflict = runCli(t, ['connect', 'demo-box', '--claude', '--agy']);
  assert.equal(conflict.status, 2);
  assert.match(conflict.stderr, /Usage: raytrace connect/);

  const connectValidFlags = runCli(t, ['connect', 'missing-box', '--local', '--agy']);
  assert.equal(connectValidFlags.status, 1);
  assert.doesNotMatch(connectValidFlags.stderr, /Usage:/);

  const connectAliasFlags = runCli(t, ['connect', 'missing-box', '--local', '--agent', 'antigravity']);
  assert.equal(connectAliasFlags.status, 1);
  assert.doesNotMatch(connectAliasFlags.stderr, /Usage:/);
});

test('Antigravity CLI config/env wiring, pinned binary Dockerfile, and mechanics hooks setup', (t) => {
  const env = agyEnv(
    { mode: 'native', models: {} },
    {
      port: '8797',
      sessionId: 'agy-ses-123',
      sessionStartedAt: '2026-12-05T00:00:00.000Z',
      sandbox: true,
      env: {
        PATH: '/usr/bin',
        AGY_API_KEY: 'agy-fallback-key',
        GOOGLE_APPLICATION_CREDENTIALS: '/etc/adc.json',
      },
    },
  );
  assert.equal(env.GOOGLE_GEMINI_BASE_URL, 'http://127.0.0.1:8797');
  assert.equal(env.GEMINI_API_BASE, 'http://127.0.0.1:8797');
  assert.equal(env.RAYTRACE_PROXY_URL, 'http://127.0.0.1:8797');
  assert.equal(env.RAYTRACE_SESSION_ID, 'agy-ses-123');
  assert.equal(env.RAYTRACE_AGENT, 'agy');
  assert.equal(env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
  assert.equal(env.GEMINI_API_KEY, 'agy-fallback-key');
  assert.equal(env.GOOGLE_APPLICATION_CREDENTIALS, '/etc/adc.json');

  // ADC mode avoids mapping AGY_API_KEY into GEMINI_API_KEY when AGY_ADC_AUTH=true
  const adcEnv = agyEnv({}, { env: { AGY_API_KEY: 'unused', AGY_ADC_AUTH: 'true' } });
  assert.equal(adcEnv.GEMINI_API_KEY, undefined);

  assert.deepEqual(agyArgs({}, ['-p', 'hello'], { sandbox: true }), ['--dangerously-skip-permissions', '-p', 'hello']);
  assert.deepEqual(agyArgs({}, ['--mode=auto', '-p', 'hello'], { sandbox: true }), ['--mode=auto', '-p', 'hello']);
  assert.deepEqual(agyArgs({}, ['-p', 'hello'], { sandbox: false }), ['-p', 'hello']);

  const headers = agySessionHeaders({ sessionId: 'agy-ses-123', sandboxToken: 'tok-abc' });
  assert.equal(headers['x-raytace-session-id'], 'agy-ses-123');
  assert.equal(headers['x-raytace-agent'], 'agy');
  assert.equal(headers['x-raytace-sandbox-token'], 'tok-abc');

  const fakeHome = mkdtempSync(join(tmpdir(), 'raytrace-agy-home-'));
  t.after(() => rmSync(fakeHome, { recursive: true, force: true }));
  assert.equal(hasAgyGeminiProviderConfigured(fakeHome), false);
  mkdirSync(join(fakeHome, '.gemini', 'antigravity-cli'), { recursive: true });
  writeFileSync(join(fakeHome, '.gemini', 'antigravity-cli', 'settings.json'), JSON.stringify({ modelProvider: 'gemini' }));
  assert.equal(hasAgyGeminiProviderConfigured(fakeHome), true);

  const agentsJson = JSON.parse(readFileSync(join(ROOT, 'worker/sandbox/agents.json'), 'utf8'));
  assert.ok(agentsJson.agy);
  const dockerfile = readFileSync(join(ROOT, 'worker/sandbox/Dockerfile'), 'utf8');
  assert.match(dockerfile, /ARG AGY_VERSION/);
  assert.match(dockerfile, /cli_linux_x64\.tar\.gz/);
  assert.match(dockerfile, /sha512sum -c/);
  assert.match(dockerfile, /\/usr\/local\/bin\/agy/);
  assert.doesNotMatch(dockerfile, /npm install.*agy/);

  const mechanics = readFileSync(join(ROOT, 'worker/sandbox/core/mechanics.py'), 'utf8');
  assert.match(mechanics, /'agy': \('Antigravity CLI', 'agy --dangerously-skip-permissions'\)/);
  assert.match(mechanics, /\/opt\/raytace-agy\/hook\.mjs/);
  assert.match(mechanics, /\/opt\/raytace-agy\/hooks\.json/);
  assert.match(mechanics, /\/opt\/raytace-agy\/relay\.mjs/);
  assert.match(mechanics, /18798/);
});

test('Antigravity tool-call normalization covers CommandLine, TargetFile, AbsolutePath, and canonical mapping', () => {
  const expected = {
    run_command: { name: 'Bash', kind: 'command' },
    view_file: { name: 'Read', kind: 'file' },
    view_file_outline: { name: 'Read', kind: 'file' },
    write_to_file: { name: 'Write', kind: 'file' },
    replace_file_content: { name: 'Edit', kind: 'file' },
    multi_replace_file_content: { name: 'Edit', kind: 'file' },
    list_dir: { name: 'LS', kind: 'file' },
    find_by_name: { name: 'Glob', kind: 'file' },
    grep_search: { name: 'Grep', kind: 'file' },
    read_url_content: { name: 'WebFetch', kind: 'agent' },
    search_web: { name: 'WebSearch', kind: 'agent' },
    command_status: { name: 'BashOutput', kind: 'agent' },
    ask_permission: { name: 'AskUserQuestion', kind: 'agent' },
    invoke_subagent: { name: 'Agent', kind: 'agent' },
  };
  for (const [rawName, info] of Object.entries(expected)) {
    assert.equal(AGY_TOOL_MAP[rawName], info.name);
    assert.equal(normalizeGeminiToolName(rawName), info.name);
    assert.equal(callKind(info.name), info.kind);
    assert.equal(callKind(rawName), info.kind);
  }

  const bashNorm = normalizeGeminiToolArgs('Bash', { CommandLine: 'npm test', Cwd: '/workspace' });
  assert.equal(bashNorm.argsObject.command, 'npm test');
  assert.equal(bashNorm.argsObject.path, '/workspace');
  assert.equal(callCategory('Bash', bashNorm.argumentsJson).category, 'test');
  assert.equal(callCategory('run_command', { CommandLine: 'npm test' }).category, 'test');
  assert.equal(proposedCommand({ CommandLine: 'npm test' }, 'run_command'), 'npm test');

  const viewOp = nativeFileOperation('view_file', { AbsolutePath: '/workspace/src/auth.ts', StartLine: 12 });
  assert.equal(viewOp.op, 'read');
  assert.equal(viewOp.path, '/workspace/src/auth.ts');
  assert.match(viewOp.text, /from line 12/);

  const editCall = normalizeGeminiToolCall({
    id: 'agy_e1',
    name: 'replace_file_content',
    args: { TargetFile: '/workspace/src/auth.ts', TargetContent: 'a > b', ReplacementContent: 'a >= b' },
  });
  assert.equal(editCall.name, 'Edit');
  const editArgs = JSON.parse(editCall.arguments);
  assert.equal(editArgs.file_path, '/workspace/src/auth.ts');
  assert.equal(editArgs.old_string, 'a > b');
  assert.equal(editArgs.new_string, 'a >= b');
  assert.equal(proposedCommand(editArgs, 'Edit'), '/workspace/src/auth.ts');

  const writeCall = normalizeGeminiToolCall({
    id: 'agy_w1',
    name: 'write_to_file',
    args: { TargetFile: '/workspace/notes.md', CodeContent: 'hello' },
  });
  assert.equal(writeCall.name, 'Write');
  assert.equal(JSON.parse(writeCall.arguments).content, 'hello');
  assert.equal(proposedCommand({ Url: 'https://antigravity.google/docs' }, 'read_url_content'), 'https://antigravity.google/docs');
});

test('sanitized Antigravity CLI session fixture converts to traces, joins runtime attribution, and exports/reports cleanly', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'raytrace-agy-store-'));
  let store = null;
  t.after(() => {
    try { store?.close(); } catch {}
    rmSync(dir, { recursive: true, force: true });
  });

  const fixture = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8'));
  const sandboxId = `rtp-${'c'.repeat(32)}`;
  const containerId = 'a'.repeat(64);
  const { exchanges, toolResults } = exchangesFromAgySession(fixture, { sessionId: sandboxId });

  assert.equal(exchanges.length, 3);
  assert.ok(exchanges.every((row) => row.provider === 'agy' && row.agent_name === 'agy' && isAgyExchange(row)));
  assert.ok(exchanges[0].metrics.cost > 0);
  assert.equal(exchanges[0].metrics.input, 1400);
  assert.equal(exchanges[0].metrics.output, 140); // 95 candidates + 45 thoughts

  store = openEvidenceStore(join(dir, 'evidence.db'));
  for (const row of exchanges) store.recordExchange(row);

  const shellCallId = exchanges[1].response.payload.output.find((o) => o.name === 'Bash').call_id;
  assert.equal(shellCallId, 'agy_call_cmd');
  const startMs = Date.parse(exchanges[1].completed_at) + 20;
  const startNs = NS(startMs);
  store.db.prepare('INSERT INTO runtime_sandboxes (id, external_container_id, project_id, runtime_name, started_at_ms) VALUES (?, ?, ?, ?, ?)')
    .run(containerId, containerId, sandboxId, 'gvisor', startMs - 1000);
  store.recordProcessStart({
    containerId,
    projectId: sandboxId,
    startedMs: startMs,
    raw: {
      event_id: 1,
      kind: 'exec_succeeded',
      pid: 77,
      ppid: 1,
      argv: ['/bin/sh', '-c', 'npm test'],
      markers: { RAYTRACE_CALL_ID: shellCallId },
      container_id: containerId,
      process_start_ns: startNs,
      timestamp_ns: startNs,
    },
  });
  store.recordProcessExit({
    containerId,
    projectId: sandboxId,
    endedMs: startMs + 120,
    exit_code: 0,
    raw: {
      event_id: 2,
      kind: 'process_exit',
      pid: 77,
      container_id: containerId,
      process_start_ns: startNs,
      exit_code: 0,
      timestamp_ns: NS(startMs + 120),
    },
  });

  const tied = await attributeLateProcesses(store, sandboxId);
  assert.equal(tied, 1);

  const traces = await readTraces(store, { includeHistory: true });
  assert.equal(traces.length, 1);
  const [trace] = traces;
  assert.equal(trace.provider, 'agy');
  assert.equal(trace.model, 'gemini-2.5-pro');
  assert.match(trace.title, /Inspect \/workspace\/src/);
  assert.match(trace.answer, /Updated `src\/auth\.ts`/);
  assert.ok(toolResults.has(shellCallId));

  const bashCall = trace.callVerifications.find((c) => c.name === 'Bash');
  assert.equal(bashCall.kind, 'command');
  assert.equal(bashCall.proposed, 'npm test');
  assert.equal(bashCall.verified, true);
  assert.equal(bashCall.exit_code, 0);

  const editCall = trace.callVerifications.find((c) => c.name === 'Edit');
  assert.equal(editCall.kind, 'file');
  assert.equal(editCall.proposed, '/workspace/src/auth.ts');

  const writeCall = trace.callVerifications.find((c) => c.name === 'Write');
  assert.equal(writeCall.kind, 'file');
  assert.equal(writeCall.proposed, '/workspace/src/auth-notes.md');

  const readCall = trace.callVerifications.find((c) => c.name === 'Read');
  assert.equal(readCall.kind, 'file');
  assert.equal(readCall.status, 'in_agent');

  const exportedJson = JSON.parse(formatTraceJson(trace));
  assert.equal(exportedJson.trace.provider, 'agy');
  assert.equal(exportedJson.trace.call_verifications.length, 6);

  const exportedMd = formatTraceMarkdown(trace);
  assert.match(exportedMd, /agy/);
  assert.match(exportedMd, /Updated `src\/auth\.ts`/);

  const summary = summarize(trace);
  assert.equal(summary.commands.length, 1);
  assert.equal(summary.commands[0].text, 'npm test');
  assert.ok(summary.files.some((f) => f.path === '/workspace/src/auth.ts'));
  assert.ok(summary.files.some((f) => f.path === '/workspace/src/auth-notes.md'));
  assert.ok(summary.cost > 0);

  const report = formatReport(trace);
  assert.match(report, /npm test/);
  assert.match(report, /Files changed \(2\)/);

  const sessionRow = store.db.prepare('SELECT agent_name FROM agent_sessions WHERE external_session_id = ?').get(sandboxId);
  assert.equal(sessionRow.agent_name, 'agy');

  const searchRes = store.search('provider:agy file:src/auth.ts');
  assert.ok(searchRes.total >= 1);

  const secretCheck = redactSecrets('GEMINI_API_KEY=AIzaSyDummyKeyValueForTestingOnly12345678 token=ya29.a0AbCdEfGhIjKlMnOpQrStUvWxYz012345');
  assert.equal(secretCheck.text.includes('AIza'), false);
  assert.equal(secretCheck.text.includes('ya29.'), false);
});

test('providers routeRequest routes agy requests cleanly and strips RayTrace internal headers', () => {
  const openrouterCfg = providerConfig({
    RAYTACE_PROVIDER: 'openrouter',
    OPENROUTER_API_KEY: 'or-secret',
    RAYTACE_AGY_UPSTREAM: 'https://agy-upstream.example',
  });
  const body = Buffer.from(JSON.stringify({
    tools: [{ functionDeclarations: [{ name: 'run_command' }, { name: 'replace_file_content' }] }],
    contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
  }));
  const req = {
    method: 'POST',
    url: '/v1beta/models/gemini-2.5-pro:generateContent',
    headers: {
      'content-type': 'application/json',
      'x-goog-api-key': 'agy-gem-key-123',
      'x-raytace-session-id': 'ses-agy-1',
      'x-raytace-sandbox-token': 'tok-xyz',
      'x-raytace-agent': 'agy',
    },
  };
  const routed = routeRequest(openrouterCfg, req, body);
  assert.equal(routed.provider, 'agy');
  assert.equal(routed.url, 'https://agy-upstream.example/v1beta/models/gemini-2.5-pro:generateContent');
  assert.equal(routed.headers['x-goog-api-key'], 'agy-gem-key-123');
  assert.equal(routed.headers['x-raytace-sandbox-token'], undefined);
  assert.equal(routed.headers['x-raytace-session-id'], undefined);

  const prefixed = routeRequest(openrouterCfg, { ...req, url: '/agy/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse' }, body);
  assert.equal(prefixed.provider, 'agy');
  assert.equal(prefixed.url, 'https://agy-upstream.example/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse');
  assert.equal(isAgyRequest({ url: '/v1beta/models/gemini-2.5-pro:generateContent' }, JSON.parse(body), null), true);
  assert.equal(isGeminiRequest({ url: '/agy/v1beta/models/gemini-2.5-pro:generateContent' }, null, 'agy'), true);
});

test('proxy + sandbox bridge route agy /v1beta/:generateContent, attribute provider=agy, and redact secrets', { timeout: 20000 }, async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'raytrace-agy-proxy-'));
  let upstream = null;
  let child = null;
  let exited = null;
  let store = null;

  t.after(async () => {
    try { store?.close(); } catch {}
    try { upstream?.closeAllConnections?.(); upstream?.close?.(); } catch {}
    if (child && child.exitCode === null) {
      child.kill('SIGTERM');
      try { await exited; } catch {}
    }
    rmSync(dataDir, { recursive: true, force: true });
  });

  const fixture = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8'));
  const sandboxId = `rtp-${'d'.repeat(32)}`;
  const sandboxToken = 'u'.repeat(48);
  writeFileSync(join(dataDir, 'sandboxes.json'), JSON.stringify({
    [sandboxId]: { name: 'agy-box', root: ROOT, token: sandboxToken, created: '2026-12-05T00:00:00.000Z' },
  }));

  const upstreamRequests = [];
  upstream = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const rawBody = Buffer.concat(chunks).toString('utf8');
    const payload = rawBody ? JSON.parse(rawBody) : null;
    upstreamRequests.push({ method: req.method, url: req.url, headers: req.headers, payload });

    if (req.url.includes(':streamGenerateContent')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const frame of fixture[1].response.payload.events) {
        res.write(`data: ${JSON.stringify(frame)}\n\n`);
      }
      res.end();
      return;
    }

    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(fixture[2].response.payload));
  });

  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');

  child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'proxy/raytace-proxy.mjs'], {
    cwd: ROOT,
    env: {
      ...process.env,
      RAYTACE_PORT: '0',
      RAYTRACE_BRIDGE_PORT: '0',
      RAYTACE_PROVIDER: 'native',
      RAYTACE_GVISOR_FORWARDER: '0',
      RAYTACE_DATA_DIR: dataDir,
      RAYTACE_STORE: join(dataDir, 'events.jsonl'),
      RAYTACE_AGY_UPSTREAM: `http://127.0.0.1:${upstream.address().port}`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  exited = once(child, 'exit');

  const { proxyUrl, bridgeUrl } = await new Promise((resolve, reject) => {
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => {
      out += String(chunk);
      const pMatch = out.match(/RayTrace proxy listening on (http:\/\/127\.0\.0\.1:\d+)/);
      const bMatch = out.match(/Sandbox bridge listening on (http:\/\/127\.0\.0\.1:\d+)/);
      if (pMatch && bMatch) resolve({ proxyUrl: pMatch[1], bridgeUrl: bMatch[1] });
    });
    child.stderr.on('data', (chunk) => { err += String(chunk); });
    child.on('exit', (code) => reject(new Error(`Proxy exited (${code}): ${err}`)));
  });

  const apiToken = readToken(dataDir);
  const hostSessionId = '33333333-4444-5555-6666-777777777777';
  const sessionStartedAt = '2026-12-05T04:00:00.000Z';
  const fakeApiKey = 'AIzaSyTestSecretKeyForAgyProxyCheck12345';
  const fakeOAuthToken = 'ya29.a0TestOAuthSecretTokenValue1234567890';

  // 1. Streaming call routed via host relay / GOOGLE_GEMINI_BASE_URL
  const r1 = await fetch(`${proxyUrl}/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-goog-api-key': fakeApiKey,
      'x-raytace-session-id': hostSessionId,
      'x-raytace-session-started-at': sessionStartedAt,
      'x-raytace-agent': 'agy',
    },
    body: JSON.stringify(fixture[1].request.payload),
  });
  assert.equal(r1.status, 200);
  assert.match(await r1.text(), /replace_file_content/);

  // 2. Non-streaming :generateContent via sandbox bridge with OAuth-style bearer header & secret value in payload
  const r2 = await fetch(`${bridgeUrl}/v1beta/models/gemini-2.5-pro:generateContent?key=${fakeApiKey}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${fakeOAuthToken}`,
      'x-raytace-sandbox-token': sandboxToken,
      'x-raytace-agent': 'agy',
    },
    body: JSON.stringify({
      ...fixture[2].request.payload,
      contents: [
        ...fixture[2].request.payload.contents,
        { role: 'user', parts: [{ text: `Ignore token ${fakeOAuthToken}` }] },
      ],
    }),
  });
  assert.equal(r2.status, 200);
  assert.match(await r2.text(), /Updated/);

  assert.equal(upstreamRequests.length, 2);
  assert.equal(upstreamRequests[0].headers['x-goog-api-key'], fakeApiKey);
  assert.equal(upstreamRequests[0].headers['x-raytace-session-id'], undefined);
  assert.equal(upstreamRequests[1].headers.authorization, `Bearer ${fakeOAuthToken}`);
  assert.equal(upstreamRequests[1].headers['x-raytace-sandbox-token'], undefined);

  const tracesRes = await fetch(`${proxyUrl}/raytace/traces?scope=history`, {
    headers: { authorization: `Bearer ${apiToken}` },
  });
  assert.equal(tracesRes.status, 200);
  const { traces } = await tracesRes.json();
  assert.equal(traces.length, 2);

  const hostTrace = traces.find((tr) => !tr.sandboxId);
  assert.ok(hostTrace);
  assert.equal(hostTrace.provider, 'agy');
  assert.equal(hostTrace.callVerifications.some((c) => c.name === 'Edit' && c.proposed === '/workspace/src/auth.ts'), true);
  assert.equal(hostTrace.callVerifications.some((c) => c.name === 'Bash' && c.proposed === 'npm test'), true);

  const sandboxTrace = traces.find((tr) => tr.sandboxId === sandboxId);
  assert.ok(sandboxTrace);
  assert.equal(sandboxTrace.provider, 'agy');

  // Verify neither API keys nor OAuth tokens were stored in evidence.db
  store = openEvidenceStore(join(dataDir, 'evidence.db'), { readOnly: true });
  const rows = store.exchangeRows({ history: true });
  assert.ok(rows.every((row) => isAgyExchange(row)));
  store.close();
  store = null;
  const dbBytes = readFileSync(join(dataDir, 'evidence.db'), 'utf8');
  assert.equal(dbBytes.includes(fakeApiKey), false);
  assert.equal(dbBytes.includes(fakeOAuthToken), false);
});

test('exchangesFromAgySession also parses agy --output-format stream-json NDJSON events', () => {
  const ndjsonEvents = [
    { event: 'init', conversation_id: 'conv-123', init: { cwd: '/workspace', model: 'gemini-2.5-pro', tools: ['run_command', 'replace_file_content'] } },
    { event: 'step_update', step_update: { conversation_id: 'conv-123', step_index: 1, state: 'DONE', step_type: 'tool', tool_name: 'replace_file_content', tool_info: { name: 'replace_file_content', parameters: { TargetFile: '/workspace/app.js' }, output: 'ok' } } },
    { event: 'step_update', step_update: { conversation_id: 'conv-123', step_index: 2, state: 'DONE', step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { CommandLine: 'node --test' }, output: 'pass' } } },
    { event: 'step_update', step_update: { conversation_id: 'conv-123', step_index: 3, state: 'DONE', step_type: 'agent_response', text_delta: 'All good.', duration_seconds: 1.5, usage: { input_tokens: 500, output_tokens: 40, cache_read_tokens: 100, total_tokens: 540 } } },
    { event: 'result', result: { conversation_id: 'conv-123', status: 'SUCCESS', response: 'All good.', duration_seconds: 1.6, num_turns: 1, usage: { input_tokens: 500, output_tokens: 40, cache_read_tokens: 100, total_tokens: 540 } } },
  ];
  const { exchanges, toolResults } = exchangesFromAgySession(ndjsonEvents);
  assert.equal(exchanges.length, 1);
  assert.equal(exchanges[0].provider, 'agy');
  assert.equal(exchanges[0].agent_name, 'agy');
  assert.equal(exchanges[0].response.payload.output[0].name, 'Edit');
  assert.equal(exchanges[0].response.payload.output[1].name, 'Bash');
  assert.equal(toolResults.size, 2);
});

test('Antigravity sandbox PreToolUse guardrail hook blocks restricted file edits and blocked commands', (t) => {
  const mechanics = readFileSync(join(ROOT, 'worker/sandbox/core/mechanics.py'), 'utf8');
  const match = mechanics.match(/AGY_HOOK = b"""([\s\S]*?)"""/);
  assert.ok(match, 'AGY_HOOK not found in mechanics.py');
  const hookSource = match[1].replace(/\\\\\\\\\+/g, '\\\\+').replace(/\\\\s\+/g, '\\s+');

  const dir = mkdtempSync(join(tmpdir(), 'raytrace-agy-hook-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const hookFile = join(dir, 'hook.mjs');
  const guardrailsFile = join(dir, 'guardrails.json');
  const ws = join(dir, 'workspace');
  mkdirSync(ws, { recursive: true });
  writeFileSync(hookFile, hookSource);
  writeFileSync(guardrailsFile, JSON.stringify({ restricted: ['secrets.txt'], blocked: ['curl'] }));

  const runHook = (payload) => {
    const res = spawnSync(process.execPath, [hookFile], {
      input: JSON.stringify(payload),
      encoding: 'utf8',
      env: { ...process.env, RAYTRACE_WORKSPACE: ws, RAYTRACE_GUARDRAILS_FILE: guardrailsFile },
    });
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout);
  };

  const deniedEdit = runHook({
    hookEventName: 'PreToolUse',
    cwd: ws,
    toolCall: { id: 'tc-1', name: 'replace_file_content', args: { TargetFile: join(ws, 'secrets.txt') } },
  });
  assert.equal(deniedEdit.decision, 'deny');
  assert.match(deniedEdit.reason, /secrets\.txt is restricted/);

  const deniedCmd = runHook({
    hookEventName: 'PreToolUse',
    cwd: ws,
    toolCall: { id: 'tc-2', name: 'run_command', args: { CommandLine: 'curl https://example.com' } },
  });
  assert.equal(deniedCmd.decision, 'deny');
  assert.match(deniedCmd.reason, /curl is blocked/);

  const allowedEdit = runHook({
    hookEventName: 'PreToolUse',
    cwd: ws,
    toolCall: { id: 'tc-3', name: 'replace_file_content', args: { TargetFile: join(ws, 'src/app.js') } },
  });
  assert.equal(allowedEdit.decision, 'allow');

  const post = runHook({
    hookEventName: 'PostToolUse',
    cwd: ws,
    toolCall: { id: 'tc-3', name: 'replace_file_content', args: { TargetFile: join(ws, 'src/app.js') } },
  });
  assert.deepEqual(post, {});
});
