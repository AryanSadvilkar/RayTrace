import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { AGENTS, normalizeAgent } from '../src/agents.mjs';
import { validateAgent } from '../src/sandbox.mjs';
import { formatTraceJson, formatTraceMarkdown } from '../src/export.mjs';
import { formatReport, summarize } from '../src/report.mjs';
import { geminiArgs, geminiEnv, geminiSessionHeaders } from '../proxy/gemini-config.mjs';
import {
  GEMINI_TOOL_MAP,
  estimateGeminiCost,
  exchangesFromGeminiSession,
  isGeminiExchange,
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
const NS = (ms) => String(BigInt(ms) * 1_000_000n);

function makeRecordedGeminiSession() {
  const baseMs = Date.now() - 25_000;
  return {
    sessionId: 'gem_ses_issue181',
    model: 'gemini-2.5-pro',
    startTime: new Date(baseMs).toISOString(),
    messages: [
      {
        id: 'u1',
        type: 'user',
        timestamp: new Date(baseMs + 100).toISOString(),
        content: 'Inspect src/, fix the timeout bug in src/auth.ts, check docs if needed, and run npm test.',
      },
      {
        id: 'g1',
        type: 'gemini',
        model: 'gemini-2.5-pro',
        timestamp: new Date(baseMs + 900).toISOString(),
        thoughts: [{ subject: 'Explore repository', description: 'List files and search for timeout checks.' }],
        tokens: { input: 1200, output: 180, cached: 400, thoughts: 60 },
        toolCalls: [
          {
            id: 'gem_call_ls',
            name: 'list_directory',
            args: { dir_path: '/workspace/src' },
            status: 'success',
            result: [{ functionResponse: { response: { output: 'auth.ts\nsession.ts\n' } } }],
          },
          {
            id: 'gem_call_glob',
            name: 'glob',
            args: { pattern: '**/*.test.ts', dir_path: '/workspace' },
            status: 'success',
            result: [{ functionResponse: { response: { output: 'test/auth.test.ts\n' } } }],
          },
          {
            id: 'gem_call_grep',
            name: 'search_file_content',
            args: { pattern: 'timeoutMs', dir_path: '/workspace/src', include: '*.ts' },
            status: 'success',
            result: [{ functionResponse: { response: { output: 'src/auth.ts:14:  return elapsed > timeoutMs;' } } }],
          },
          {
            id: 'gem_call_read',
            name: 'read_file',
            args: { file_path: '/workspace/src/auth.ts', offset: 1, limit: 50 },
            status: 'success',
            result: [{ functionResponse: { response: { output: 'export const expired = (elapsed, timeoutMs) => elapsed > timeoutMs;' } } }],
          },
        ],
      },
      {
        id: 'g2',
        type: 'gemini',
        model: 'gemini-2.5-pro',
        timestamp: new Date(baseMs + 2_200).toISOString(),
        tokens: { input: 2100, output: 240, cached: 1000, thoughts: 40 },
        toolCalls: [
          {
            id: 'gem_call_websearch',
            name: 'google_web_search',
            args: { query: 'node test runner timeout options' },
            status: 'success',
            result: 'Node.js test runner supports --test-timeout.',
          },
          {
            id: 'gem_call_webfetch',
            name: 'web_fetch',
            args: { url: 'https://nodejs.org/api/test.html' },
            status: 'success',
            result: 'Test runner API reference',
          },
          {
            id: 'gem_call_replace',
            name: 'replace',
            args: {
              file_path: '/workspace/src/auth.ts',
              old_string: 'elapsed > timeoutMs',
              new_string: 'elapsed >= timeoutMs',
            },
            status: 'success',
            result: 'Replaced 1 occurrence in /workspace/src/auth.ts',
          },
          {
            id: 'gem_call_write',
            name: 'write_file',
            args: {
              file_path: '/workspace/src/auth-notes.md',
              content: 'Fixed boundary timeout check.\n',
            },
            status: 'success',
            result: 'Wrote /workspace/src/auth-notes.md',
          },
          {
            id: 'gem_call_shell',
            name: 'run_shell_command',
            args: { command: 'npm test', dir_path: '/workspace' },
            status: 'success',
            result: '1 passing\n',
          },
        ],
      },
      {
        id: 'g3',
        type: 'gemini',
        model: 'gemini-2.5-pro',
        timestamp: new Date(baseMs + 3_400).toISOString(),
        tokens: { input: 2500, output: 95, cached: 1500, thoughts: 10 },
        content: 'Fixed the boundary comparison in `src/auth.ts` and verified with `npm test` (1 passing).',
      },
    ],
  };
}

function runCli(t, args) {
  const home = mkdtempSync(join(tmpdir(), 'raytrace-gemini-cli-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    timeout: 10_000,
    env: { ...process.env, RAYTRACE_HOME: home, RAYTRACE_NO_UPDATE_CHECK: '1' },
  });
}

test('CLI flags, agent registry, and alias normalization support gemini and gemini-cli', (t) => {
  assert.equal(AGENTS.gemini.name, 'Gemini CLI');
  assert.equal(AGENTS.gemini.command, 'gemini --yolo');
  assert.equal(normalizeAgent('gemini'), 'gemini');
  assert.equal(normalizeAgent('gemini-cli'), 'gemini');
  assert.equal(normalizeAgent('GEMINI-CLI'), 'gemini');
  assert.equal(validateAgent('gemini'), 'gemini');
  assert.equal(validateAgent('gemini-cli'), 'gemini');
  assert.equal(validateAgent(null), null);
  assert.throws(() => validateAgent('unknown-agent'), /Invalid agent/);

  const help = runCli(t, ['help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--agent claude\|codex\|gemini/);
  assert.match(help.stdout, /--claude\|--codex\|--gemini/);
  assert.match(help.stdout, /raytrace gemini \[args\.\.\.\]/);

  const badAgent = runCli(t, ['connect', 'demo-box', '--agent', 'unknown-agent']);
  assert.equal(badAgent.status, 2);
  assert.match(badAgent.stderr, /Invalid agent/);

  const conflict = runCli(t, ['connect', 'demo-box', '--claude', '--gemini']);
  assert.equal(conflict.status, 2);
  assert.match(conflict.stderr, /Usage: raytrace connect/);

  const badCreateAgent = runCli(t, ['sandbox', 'create', '--agent', 'unknown-agent']);
  assert.equal(badCreateAgent.status, 2);
  assert.match(badCreateAgent.stderr, /Invalid agent/);

  const connectValidFlags = runCli(t, ['connect', 'missing-box', '--local', '--gemini']);
  assert.equal(connectValidFlags.status, 1);
  assert.doesNotMatch(connectValidFlags.stderr, /Usage:/);

  const connectAliasFlags = runCli(t, ['connect', 'missing-box', '--local', '--agent', 'gemini-cli']);
  assert.equal(connectAliasFlags.status, 1);
  assert.doesNotMatch(connectAliasFlags.stderr, /Usage:/);
});

test('Gemini CLI config/env wiring and sandbox image/mechanics setup', () => {
  const env = geminiEnv(
    { mode: 'native', models: {} },
    {
      port: '8797',
      sessionId: 'ses-123',
      sessionStartedAt: '2026-12-04T00:00:00.000Z',
      sandbox: true,
      env: { PATH: '/usr/bin', GEMINI_API_KEY: 'gem-secret-key' },
    },
  );
  assert.equal(env.GOOGLE_GEMINI_BASE_URL, 'http://127.0.0.1:8797');
  assert.equal(env.GEMINI_API_BASE, 'http://127.0.0.1:8797');
  assert.equal(env.RAYTRACE_PROXY_URL, 'http://127.0.0.1:8797');
  assert.equal(env.RAYTRACE_SESSION_ID, 'ses-123');
  assert.equal(env.RAYTRACE_AGENT, 'gemini');
  assert.equal(env.GEMINI_CLI_SYSTEM_SETTINGS_PATH, '/etc/gemini-cli/settings.json');
  assert.equal(env.GEMINI_API_KEY, 'gem-secret-key');

  assert.deepEqual(geminiArgs({}, ['-p', 'hello'], { sandbox: true }), ['--yolo', '-p', 'hello']);
  assert.deepEqual(geminiArgs({}, ['--approval-mode=yolo', '-p', 'hello'], { sandbox: true }), ['--approval-mode=yolo', '-p', 'hello']);
  assert.deepEqual(geminiArgs({}, ['-p', 'hello'], { sandbox: false }), ['-p', 'hello']);

  const headers = geminiSessionHeaders({ sessionId: 'ses-123', sandboxToken: 'tok-abc' });
  assert.equal(headers['x-raytace-session-id'], 'ses-123');
  assert.equal(headers['x-raytace-agent'], 'gemini');
  assert.equal(headers['x-raytace-sandbox-token'], 'tok-abc');

  const agentsJson = JSON.parse(readFileSync(join(ROOT, 'worker/sandbox/agents.json'), 'utf8'));
  assert.ok(agentsJson.gemini);
  const dockerfile = readFileSync(join(ROOT, 'worker/sandbox/Dockerfile'), 'utf8');
  assert.match(dockerfile, /@google\/gemini-cli@\$\{GEMINI_CLI_VERSION\}/);
  const mechanics = readFileSync(join(ROOT, 'worker/sandbox/core/mechanics.py'), 'utf8');
  assert.match(mechanics, /'gemini': \('Gemini CLI', 'gemini --yolo'\)/);
  assert.match(mechanics, /\/etc\/gemini-cli\/settings\.json/);
  assert.match(mechanics, /GOOGLE_GEMINI_BASE_URL/);
  assert.match(mechanics, /GEMINI_API_BASE/);
});

test('tool-call normalization, callKind, callCategory, nativeFileOperation, and proposedCommand cover Gemini tools', () => {
  const expected = {
    run_shell_command: { name: 'Bash', kind: 'command', category: 'test' },
    shell: { name: 'Bash', kind: 'command', category: 'run' },
    read_file: { name: 'Read', kind: 'file', category: 'read' },
    write_file: { name: 'Write', kind: 'file', category: 'write' },
    edit_file: { name: 'Edit', kind: 'file', category: 'edit' },
    replace: { name: 'Edit', kind: 'file', category: 'edit' },
    list_directory: { name: 'LS', kind: 'file', category: 'search' },
    glob: { name: 'Glob', kind: 'file', category: 'search' },
    grep: { name: 'Grep', kind: 'file', category: 'search' },
    search_file_content: { name: 'Grep', kind: 'file', category: 'search' },
    web_fetch: { name: 'WebFetch', kind: 'agent', category: 'web' },
    google_web_search: { name: 'WebSearch', kind: 'agent', category: 'web' },
  };
  for (const [rawName, info] of Object.entries(expected)) {
    assert.equal(GEMINI_TOOL_MAP[rawName], info.name);
    assert.equal(normalizeGeminiToolName(rawName), info.name);
    assert.equal(callKind(info.name), info.kind);
    assert.equal(callKind(rawName), info.kind);
  }

  // Raw and normalized arguments resolve file paths, patterns, and commands uniformly.
  const shellNorm = normalizeGeminiToolArgs('Bash', { command: 'npm test', dir_path: '/workspace' });
  assert.equal(shellNorm.argsObject.command, 'npm test');
  assert.equal(callCategory('Bash', shellNorm.argumentsJson).category, 'test');
  assert.equal(callCategory('run_shell_command', { command: 'npm test' }).category, 'test');
  assert.equal(proposedCommand({ command: 'npm test' }, 'run_shell_command'), 'npm test');

  const readOp = nativeFileOperation('read_file', { absolute_path: '/workspace/src/auth.ts', start_line: 10 });
  assert.equal(readOp.op, 'read');
  assert.equal(readOp.path, '/workspace/src/auth.ts');
  assert.match(readOp.text, /from line 10/);

  const grepOp = nativeFileOperation('search_file_content', { pattern: 'timeoutMs', dir_path: 'src' });
  assert.equal(grepOp.op, 'listed');
  assert.equal(grepOp.path, 'src');
  assert.equal(grepOp.text, '"timeoutMs" in src');

  const lsOp = nativeFileOperation('list_directory', { dir_path: '/workspace/src' });
  assert.equal(lsOp.op, 'listed');
  assert.equal(lsOp.path, '/workspace/src');

  const editNorm = normalizeGeminiToolCall({ id: 'c1', name: 'replace', args: { file_path: '/workspace/a.ts', oldString: 'a', newString: 'b' } });
  assert.equal(editNorm.name, 'Edit');
  assert.equal(JSON.parse(editNorm.arguments).file_path, '/workspace/a.ts');
  assert.equal(JSON.parse(editNorm.arguments).old_string, 'a');
  assert.equal(JSON.parse(editNorm.arguments).new_string, 'b');

  assert.equal(proposedCommand({ url: 'https://nodejs.org/api/test.html' }, 'WebFetch'), 'https://nodejs.org/api/test.html');
  assert.equal(proposedCommand({ query: 'node test runner' }, 'google_web_search'), 'node test runner');
});

test('recorded Gemini CLI session converts to traces, joins runtime attribution, and exports/reports cleanly', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'raytrace-gemini-store-'));
  let store = null;
  t.after(() => {
    try { store?.close(); } catch {}
    rmSync(dir, { recursive: true, force: true });
  });

  const sandboxId = `rtp-${'a'.repeat(32)}`;
  const containerId = 'g'.repeat(64);
  const session = makeRecordedGeminiSession();
  const { exchanges, toolResults } = exchangesFromGeminiSession(session, { sessionId: sandboxId });
  assert.equal(exchanges.length, 3);
  assert.equal(exchanges[0].agent_name, 'gemini');
  assert.ok(exchanges[0].metrics.cost > 0);
  assert.equal(exchanges[0].metrics.input, 1200);
  assert.equal(exchanges[0].metrics.output, 240); // 180 output + 60 thoughts

  store = openEvidenceStore(join(dir, 'evidence.db'));
  for (const row of exchanges) store.recordExchange(row);

  // Simulate gVisor exec for run_shell_command -> Bash (`npm test`)
  const shellCallId = exchanges[1].response.payload.output.find((o) => o.name === 'Bash').call_id;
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
      pid: 42,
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
    endedMs: startMs + 150,
    exit_code: 0,
    raw: {
      event_id: 2,
      kind: 'process_exit',
      pid: 42,
      container_id: containerId,
      process_start_ns: startNs,
      exit_code: 0,
      timestamp_ns: NS(startMs + 150),
    },
  });
  const tied = await attributeLateProcesses(store, sandboxId);
  assert.equal(tied, 1);

  const traces = await readTraces(store, { includeHistory: true });
  assert.equal(traces.length, 1);
  const [trace] = traces;
  assert.equal(trace.model, 'gemini-2.5-pro');
  assert.equal(trace.provider, 'gemini');
  assert.match(trace.title, /Inspect src\/, fix the timeout bug/);
  assert.match(trace.answer, /Fixed the boundary comparison/);
  assert.ok(toolResults.has(shellCallId));

  const bashCall = trace.callVerifications.find((c) => c.name === 'Bash');
  assert.equal(bashCall.kind, 'command');
  assert.equal(bashCall.proposed, 'npm test');
  assert.equal(bashCall.verified, true);
  assert.equal(bashCall.exit_code, 0);

  const writeCall = trace.callVerifications.find((c) => c.name === 'Write');
  assert.equal(writeCall.kind, 'file');
  assert.equal(writeCall.proposed, '/workspace/src/auth-notes.md');

  const editCall = trace.callVerifications.find((c) => c.name === 'Edit');
  assert.equal(editCall.kind, 'file');
  assert.equal(editCall.proposed, '/workspace/src/auth.ts');

  const readCall = trace.callVerifications.find((c) => c.name === 'Read');
  assert.equal(readCall.kind, 'file');
  assert.equal(readCall.status, 'in_agent');

  const searchCall = trace.callVerifications.find((c) => c.name === 'WebSearch');
  assert.equal(searchCall.kind, 'agent');
  assert.equal(searchCall.category, 'web');

  // Verify export and PR report integration
  const exportedJson = JSON.parse(formatTraceJson(trace));
  assert.equal(exportedJson.trace.model, 'gemini-2.5-pro');
  assert.equal(exportedJson.trace.call_verifications.length, 9);

  const exportedMd = formatTraceMarkdown(trace);
  assert.match(exportedMd, /gemini-2\.5-pro/);
  assert.match(exportedMd, /Fixed the boundary comparison/);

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
  assert.equal(sessionRow.agent_name, 'gemini');
});

test('providers routeRequest handles Gemini routes in both native and openrouter modes without leaking internal headers', () => {
  const openrouterCfg = providerConfig({ RAYTACE_PROVIDER: 'openrouter', OPENROUTER_API_KEY: 'or-secret', RAYTACE_GEMINI_UPSTREAM: 'https://gemini.example' });
  const req = {
    method: 'POST',
    url: '/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse',
    headers: {
      'content-type': 'application/json',
      'x-goog-api-key': 'gem-key-123',
      'x-raytace-session-id': 'ses-abc',
      'x-raytace-sandbox-token': 'tok-xyz',
      'x-raytace-agent': 'gemini',
    },
  };
  const body = Buffer.from(JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }));
  const routed = routeRequest(openrouterCfg, req, body);
  assert.equal(routed.provider, 'gemini');
  assert.equal(routed.url, 'https://gemini.example/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse');
  assert.equal(routed.headers['x-goog-api-key'], 'gem-key-123');
  assert.equal(routed.headers['x-raytace-sandbox-token'], undefined);
  assert.equal(routed.headers['x-raytace-session-id'], undefined);

  const prefixed = routeRequest(openrouterCfg, { ...req, url: '/gemini/v1beta/models/gemini-2.5-pro:generateContent' }, body);
  assert.equal(prefixed.provider, 'gemini');
  assert.equal(prefixed.url, 'https://gemini.example/v1beta/models/gemini-2.5-pro:generateContent');
});

test('proxy + sandbox bridge capture Gemini REST JSON, SSE streams, tool calls, and usage/cost end-to-end', { timeout: 20000 }, async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'raytrace-gemini-proxy-'));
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

  const sandboxId = `rtp-${'b'.repeat(32)}`;
  const sandboxToken = 't'.repeat(48);
  writeFileSync(join(dataDir, 'sandboxes.json'), JSON.stringify({
    [sandboxId]: { name: 'gem-box', root: ROOT, token: sandboxToken, created: '2026-12-04T00:00:00.000Z' },
  }));

  const upstreamRequests = [];
  upstream = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    upstreamRequests.push({ url: req.url, headers: req.headers, payload });

    if (req.url.includes(':streamGenerateContent')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const hasToolResult = (payload.contents || []).some((c) => (c.parts || []).some((p) => p.functionResponse));
      if (!hasToolResult) {
        res.write(`data: ${JSON.stringify({
          responseId: 'gem_resp_1',
          modelVersion: 'gemini-2.5-pro',
          candidates: [{ content: { role: 'model', parts: [{ text: 'Checking files...', thought: true }] } }],
        })}\n\n`);
        res.end(`data: ${JSON.stringify({
          responseId: 'gem_resp_1',
          modelVersion: 'gemini-2.5-pro',
          candidates: [{
            content: {
              role: 'model',
              parts: [{ functionCall: { id: 'fc_1', name: 'run_shell_command', args: { command: 'npm test' } } }],
            },
            finishReason: 'STOP',
          }],
          usageMetadata: { promptTokenCount: 800, candidatesTokenCount: 40, thoughtsTokenCount: 20, totalTokenCount: 860 },
        })}\n\n`);
      } else {
        res.end(`data: ${JSON.stringify({
          responseId: 'gem_resp_2',
          modelVersion: 'gemini-2.5-pro',
          candidates: [{
            content: { role: 'model', parts: [{ text: 'All tests passed.' }] },
            finishReason: 'STOP',
          }],
          usageMetadata: { promptTokenCount: 1100, candidatesTokenCount: 30, cachedContentTokenCount: 500, totalTokenCount: 1130 },
        })}\n\n`);
      }
      return;
    }

    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      responseId: 'gem_resp_json',
      modelVersion: 'gemini-2.5-flash',
      candidates: [{
        content: {
          role: 'model',
          parts: [{ functionCall: { name: 'read_file', args: { file_path: 'README.md' } } }],
        },
        finishReason: 'STOP',
      }],
      usageMetadata: { promptTokenCount: 300, candidatesTokenCount: 25, totalTokenCount: 325 },
    }));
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
      RAYTACE_GEMINI_UPSTREAM: `http://127.0.0.1:${upstream.address().port}`,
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
  const hostSessionId = '11111111-2222-3333-4444-555555555555';
  const sessionStartedAt = '2026-12-04T01:00:00.000Z';

  // 1. Streaming Gemini CLI session via proxy (/v1beta/models/...:streamGenerateContent?alt=sse)
  const turn1Req = {
    systemInstruction: { parts: [{ text: 'You are Gemini CLI.' }] },
    tools: [{ functionDeclarations: [{ name: 'run_shell_command', parameters: { type: 'OBJECT' } }] }],
    contents: [{ role: 'user', parts: [{ text: 'Run npm test and summarize.' }] }],
  };
  const r1 = await fetch(`${proxyUrl}/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-goog-api-key': 'gemini-test-key',
      'x-raytace-session-id': hostSessionId,
      'x-raytace-session-started-at': sessionStartedAt,
      'x-raytace-agent': 'gemini',
    },
    body: JSON.stringify(turn1Req),
  });
  assert.equal(r1.status, 200);
  const sseBody1 = await r1.text();
  assert.match(sseBody1, /run_shell_command/);

  const turn2Req = {
    ...turn1Req,
    contents: [
      ...turn1Req.contents,
      { role: 'model', parts: [{ functionCall: { id: 'fc_1', name: 'run_shell_command', args: { command: 'npm test' } } }] },
      { role: 'user', parts: [{ functionResponse: { id: 'fc_1', name: 'run_shell_command', response: { output: '1 passing' } } }] },
    ],
  };
  const r2 = await fetch(`${proxyUrl}/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-goog-api-key': 'gemini-test-key',
      'x-raytace-session-id': hostSessionId,
      'x-raytace-session-started-at': sessionStartedAt,
      'x-raytace-agent': 'gemini',
    },
    body: JSON.stringify(turn2Req),
  });
  assert.equal(r2.status, 200);
  assert.match(await r2.text(), /All tests passed/);

  // 2. Non-streaming JSON call routed via sandbox bridge with sandbox token
  const r3 = await fetch(`${bridgeUrl}/v1beta/models/gemini-2.5-flash:generateContent`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-goog-api-key': 'gemini-sandbox-key',
      'x-raytace-sandbox-token': sandboxToken,
    },
    body: JSON.stringify({
      tools: [{ functionDeclarations: [{ name: 'read_file' }] }],
      contents: [{ role: 'user', parts: [{ text: 'Read README.md' }] }],
    }),
  });
  assert.equal(r3.status, 200);
  assert.match(await r3.text(), /read_file/);

  // Verify upstream received x-goog-api-key but never RayTrace internal headers
  assert.equal(upstreamRequests.length, 3);
  assert.equal(upstreamRequests[0].headers['x-goog-api-key'], 'gemini-test-key');
  assert.equal(upstreamRequests[0].headers['x-raytace-session-id'], undefined);
  assert.equal(upstreamRequests[2].headers['x-goog-api-key'], 'gemini-sandbox-key');
  assert.equal(upstreamRequests[2].headers['x-raytace-sandbox-token'], undefined);

  // Verify dashboard /raytace/traces returns both Gemini sessions with normalized calls and metrics
  const tracesRes = await fetch(`${proxyUrl}/raytace/traces?scope=history`, {
    headers: { authorization: `Bearer ${apiToken}` },
  });
  assert.equal(tracesRes.status, 200);
  const { traces } = await tracesRes.json();
  assert.equal(traces.length, 2);

  const streamTrace = traces.find((tr) => tr.model === 'gemini-2.5-pro');
  assert.ok(streamTrace);
  assert.equal(streamTrace.provider, 'gemini');
  assert.equal(streamTrace.title, 'Run npm test and summarize.');
  assert.equal(streamTrace.answer, 'All tests passed.');
  assert.equal(streamTrace.requests.length, 2);
  assert.equal(streamTrace.requests[0].input_tokens, 800);
  assert.equal(streamTrace.requests[0].output_tokens, 60);
  assert.ok(streamTrace.requests[0].cost > 0);
  assert.equal(streamTrace.callVerifications[0].name, 'Bash');
  assert.equal(streamTrace.callVerifications[0].proposed, 'npm test');

  const sandboxTrace = traces.find((tr) => tr.sandboxId === sandboxId);
  assert.ok(sandboxTrace);
  assert.equal(sandboxTrace.model, 'gemini-2.5-flash');
  assert.equal(sandboxTrace.callVerifications[0].name, 'Read');
  assert.equal(sandboxTrace.callVerifications[0].proposed, 'README.md');

  // Verify normalized exchange shape and redact safety on disk
  store = openEvidenceStore(join(dataDir, 'evidence.db'), { readOnly: true });
  const rows = store.exchangeRows({ history: true });
  assert.ok(rows.every((row) => isGeminiExchange(row)));
  store.close();
  store = null;
  const dbBytes = readFileSync(join(dataDir, 'evidence.db'), 'utf8');
  assert.equal(dbBytes.includes('gemini-test-key'), false);
  assert.equal(dbBytes.includes('gemini-sandbox-key'), false);

  // Direct normalizeGeminiExchange check on OpenAI-compatible payload with Gemini tools
  const compat = normalizeGeminiExchange({
    provider: 'openrouter',
    route: '/v1/chat/completions',
    timestamp: '2026-12-04T00:00:00.000Z',
    completed_at: '2026-12-04T00:00:01.000Z',
    request: {
      headers: { 'x-raytace-agent': 'gemini' },
      payload: { model: 'google/gemini-2.5-pro', messages: [{ role: 'user', content: 'Check status' }] },
    },
    response: {
      status: 200,
      payload: {
        id: 'chat_1',
        model: 'google/gemini-2.5-pro',
        choices: [{
          finish_reason: 'tool_calls',
          message: {
            tool_calls: [{ id: 'tc_1', type: 'function', function: { name: 'run_shell_command', arguments: '{"command":"git status"}' } }],
          },
        }],
        usage: { prompt_tokens: 100, completion_tokens: 20, cost: 0.0005 },
      },
    },
  });
  assert.equal(isGeminiRequest({ url: '/v1/chat/completions', headers: { 'x-raytace-agent': 'gemini' } }), true);
  assert.equal(compat.agent_name, 'gemini');
  assert.equal(compat.response.payload.output[0].name, 'Bash');
  assert.equal(compat.metrics.cost, 0.0005);
});
