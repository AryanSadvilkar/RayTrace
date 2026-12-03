import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { AGENTS } from '../src/agents.mjs';
import { validateAgent } from '../src/sandbox.mjs';
import { opencodeConfig, opencodeEnv, opencodeArgs, TOKEN_ENV, SANDBOX_TOKEN_ENV } from '../proxy/opencode-config.mjs';
import {
  OPENCODE_TOOL_MAP,
  normalizeOpenCodeToolName,
  normalizeOpenCodeToolArgs,
  normalizeOpenCodeToolCall,
  isOpenCodeRequest,
  isOpenCodeExchange,
  normalizeOpenCodeExchange,
  exchangesFromOpenCodeSession,
} from '../proxy/opencode-adapter.mjs';
import { openEvidenceStore } from '../proxy/evidence-store.mjs';
import { attributeLateProcesses } from '../proxy/runtime-attribution.mjs';
import { readTraces } from '../proxy/trace-view.mjs';
import { callKind, nativeFileOperation } from '../proxy/tool-metadata.mjs';
import { callCategory } from '../proxy/call-category.mjs';
import { routeRequest } from '../proxy/providers.mjs';
import { readToken } from '../proxy/local-token.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CLI = fileURLToPath(new URL('../bin/raytrace.mjs', import.meta.url));
const NS = (ms) => String(BigInt(ms) * 1_000_000n);

function makeRecordedOpenCodeSession() {
  const baseMs = Date.now() - 20_000;
  return {
    info: {
      id: 'ses_oc_issue182',
      version: '1.19.6',
      title: 'Fix login timeout check and verify tests',
      time: { created: baseMs, updated: baseMs + 12_000 },
    },
    messages: [
      {
        info: { id: 'msg_sys', role: 'system', time: { created: baseMs } },
        parts: [{ type: 'text', text: 'You are OpenCode running inside a RayTrace sandbox.' }],
      },
      {
        info: { id: 'msg_u1', role: 'user', time: { created: baseMs + 100 } },
        parts: [{ type: 'text', text: 'Find the timeout bug in src/auth.ts, fix it, fetch docs if needed, and run tests.' }],
      },
      {
        info: {
          id: 'msg_a1',
          role: 'assistant',
          providerID: 'openrouter',
          modelID: 'anthropic/claude-sonnet-4',
          cost: 0.0124,
          tokens: { input: 1400, output: 185, cache: { read: 600, write: 200 } },
          time: { created: baseMs + 300, completed: baseMs + 1_100 },
        },
        parts: [
          { type: 'reasoning', text: 'Let us inspect the repo layout and grep for timeoutMs first.' },
          {
            type: 'tool',
            callID: 'oc_call_list',
            tool: 'list',
            state: {
              status: 'completed',
              input: { path: 'src' },
              output: 'src/auth.ts\nsrc/session.ts\n',
              time: { start: baseMs + 1_120, end: baseMs + 1_180 },
            },
          },
          {
            type: 'tool',
            callID: 'oc_call_glob',
            tool: 'glob',
            state: {
              status: 'completed',
              input: { pattern: '**/*.test.ts', path: '.' },
              output: 'test/auth.test.ts\n',
              time: { start: baseMs + 1_190, end: baseMs + 1_230 },
            },
          },
          {
            type: 'tool',
            callID: 'oc_call_grep',
            tool: 'grep',
            state: {
              status: 'completed',
              input: { pattern: 'timeoutMs', path: 'src/auth.ts' },
              output: 'src/auth.ts:14:  const expired = elapsed > timeoutMs;',
              time: { start: baseMs + 1_240, end: baseMs + 1_290 },
            },
          },
          {
            type: 'tool',
            callID: 'oc_call_read',
            tool: 'read',
            state: {
              status: 'completed',
              input: { filePath: '/workspace/src/auth.ts', offset: 1, limit: 40 },
              output: '14:  const expired = elapsed > timeoutMs;',
              time: { start: baseMs + 1_300, end: baseMs + 1_360 },
            },
          },
        ],
      },
      {
        info: {
          id: 'msg_a2',
          role: 'assistant',
          providerID: 'openrouter',
          modelID: 'anthropic/claude-sonnet-4',
          cost: 0.0091,
          tokens: { input: 2100, output: 140, cache: { read: 1200, write: 0 } },
          time: { created: baseMs + 2_000, completed: baseMs + 3_100 },
        },
        parts: [
          {
            type: 'tool',
            callID: 'oc_call_edit',
            tool: 'edit',
            state: {
              status: 'completed',
              input: {
                filePath: '/workspace/src/auth.ts',
                oldString: 'const expired = elapsed > timeoutMs;',
                newString: 'const expired = elapsed >= timeoutMs;',
              },
              output: 'Edited /workspace/src/auth.ts',
              time: { start: baseMs + 3_150, end: baseMs + 3_210 },
            },
          },
          {
            type: 'tool',
            callID: 'oc_call_write',
            tool: 'write',
            state: {
              status: 'completed',
              input: { filePath: '/workspace/test/auth.test.ts', content: 'assert.equal(isExpired(100, 100), true);\n' },
              output: 'Wrote /workspace/test/auth.test.ts',
              time: { start: baseMs + 3_220, end: baseMs + 3_260 },
            },
          },
          {
            type: 'tool',
            callID: 'oc_call_patch',
            tool: 'patch',
            state: {
              status: 'completed',
              input: { patchText: '*** Begin Patch\n*** Update File: /workspace/README.md\n@@\n-old\n+new\n*** End Patch\n' },
              output: 'Applied patch cleanly',
              time: { start: baseMs + 3_270, end: baseMs + 3_320 },
            },
          },
          {
            type: 'tool',
            callID: 'oc_call_todo',
            tool: 'todowrite',
            state: {
              status: 'completed',
              input: { todos: [{ id: '1', content: 'Run tests', status: 'in_progress' }] },
              output: 'Updated todos',
              time: { start: baseMs + 3_330, end: baseMs + 3_350 },
            },
          },
        ],
      },
      {
        info: {
          id: 'msg_a3',
          role: 'assistant',
          providerID: 'openai',
          modelID: 'gpt-5-codex',
          tokens: { input: 2400, output: 110 },
          time: { created: baseMs + 4_000, completed: baseMs + 4_900 },
        },
        parts: [
          {
            type: 'tool',
            callID: 'oc_call_fetch',
            tool: 'webfetch',
            state: {
              status: 'completed',
              input: { url: 'https://docs.example.test/auth-timeouts', format: 'markdown' },
              output: '200 OK',
              time: { start: baseMs + 4_950, end: baseMs + 5_100 },
            },
          },
          {
            type: 'tool',
            callID: 'oc_call_bash',
            tool: 'bash',
            state: {
              status: 'completed',
              input: { command: 'node --test test/auth.test.ts', description: 'Run auth boundary test' },
              output: 'ok 1 - auth boundary passes',
              time: { start: baseMs + 5_200, end: baseMs + 5_900 },
            },
          },
        ],
      },
      {
        info: {
          id: 'msg_a4',
          role: 'assistant',
          providerID: 'anthropic',
          modelID: 'claude-sonnet-4-5',
          tokens: { input: 2800, output: 64 },
          time: { created: baseMs + 6_200, completed: baseMs + 6_700 },
        },
        parts: [{ type: 'text', text: 'Updated `src/auth.ts` so `elapsed >= timeoutMs` expires on boundary, added `test/auth.test.ts`, and verified `node --test test/auth.test.ts` passes.' }],
      },
    ],
  };
}

function runCli(t, args) {
  const home = mkdtempSync(join(tmpdir(), 'raytrace-opencode-cli-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    timeout: 10_000,
    env: { ...process.env, RAYTRACE_HOME: home, RAYTRACE_NO_UPDATE_CHECK: '1' },
  });
  assert.ifError(result.error);
  return result;
}

async function freePort() {
  const srv = createServer();
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  const { port } = srv.address();
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

test('OpenCode agent registration, Dockerfile pin, setup script, and CLI flags', (t) => {
  assert.deepEqual(AGENTS.opencode, { name: 'OpenCode', command: 'opencode' });
  assert.equal(validateAgent('opencode'), 'opencode');
  assert.equal(validateAgent('  OpenCode '), 'opencode');
  assert.equal(validateAgent(null), null);
  assert.throws(() => validateAgent('gemini'), /Choose one of: claude, codex, opencode/);

  const agentsJson = JSON.parse(readFileSync(join(ROOT, 'worker/sandbox/agents.json'), 'utf8'));
  assert.match(agentsJson.opencode, /^\d+\.\d+\.\d+/);

  const dockerfile = readFileSync(join(ROOT, 'worker/sandbox/Dockerfile'), 'utf8');
  assert.match(dockerfile, /ARG OPENCODE_VERSION/);
  assert.match(dockerfile, /opencode-ai@\$\{OPENCODE_VERSION\}/);

  const setupPy = readFileSync(join(ROOT, 'worker/sandbox/setup.py'), 'utf8');
  assert.match(setupPy, /--opencode/);
  assert.match(setupPy, /OPENCODE_VERSION/);

  const badAgent = runCli(t, ['sandbox', 'create', '--agent', 'invalid']);
  assert.equal(badAgent.status, 2);
  assert.match(badAgent.stderr, /Invalid agent "invalid".*claude, codex, opencode/);

  const help = runCli(t, ['help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /raytrace opencode/);
  assert.match(help.stdout, /--agent/);
  assert.match(help.stdout, /--opencode/);
});

test('opencodeConfig, opencodeEnv, and opencodeArgs route providers through proxy safely', () => {
  const nativeCfg = opencodeConfig(
    { mode: 'native', models: {} },
    {
      port: '8797',
      sessionId: 'rtp-11112222333344445555666677778888',
      sessionStartedAt: '2026-01-01T00:00:00.000Z',
      sandbox: true,
      sandboxTokenEnv: SANDBOX_TOKEN_ENV,
    },
  );
  assert.equal(nativeCfg.permission, 'allow');
  assert.equal(nativeCfg.provider.openai.options.baseURL, 'http://127.0.0.1:8797/v1');
  assert.equal(nativeCfg.provider.anthropic.options.baseURL, 'http://127.0.0.1:8797/v1');
  assert.equal(nativeCfg.provider.openrouter.options.baseURL, 'http://127.0.0.1:8797/openrouter/v1');
  assert.equal(nativeCfg.provider.openai.options.headers['x-raytace-agent'], 'opencode');
  assert.equal(nativeCfg.provider.openai.options.headers['x-raytace-sandbox-token'], `{env:${SANDBOX_TOKEN_ENV}}`);
  assert.equal(nativeCfg.provider.raytrace_openrouter, undefined);

  const orConfig = { mode: 'openrouter', defaultModel: 'coder', models: { coder: 'qwen/qwen3-coder', claude: 'anthropic/claude-sonnet-4' } };
  const orEnv = opencodeEnv(orConfig, {
    port: '9100',
    token: 'rt_secret_should_not_be_in_json',
    sessionId: 'sess-oc-1',
    sandbox: false,
    env: { PATH: '/usr/bin' },
  });
  assert.equal(orEnv[TOKEN_ENV], 'rt_secret_should_not_be_in_json');
  assert.equal(orEnv.OPENAI_BASE_URL, 'http://127.0.0.1:9100/v1');
  assert.equal(orEnv.ANTHROPIC_BASE_URL, 'http://127.0.0.1:9100/v1');
  assert.equal(orEnv.OPENCODE_CONFIG_CONTENT.includes('rt_secret_should_not_be_in_json'), false);
  const parsedOr = JSON.parse(orEnv.OPENCODE_CONFIG_CONTENT);
  assert.equal(parsedOr.provider.raytrace_openrouter.options.apiKey, `{env:${TOKEN_ENV}}`);
  assert.ok(parsedOr.provider.raytrace_openrouter.models['qwen/qwen3-coder']);

  assert.deepEqual(opencodeArgs(orConfig, ['run', 'hello']), ['-m', 'raytrace_openrouter/coder', 'run', 'hello']);
  assert.deepEqual(opencodeArgs(orConfig, ['-m', 'claude', 'run']), ['-m', 'raytrace_openrouter/anthropic/claude-sonnet-4', 'run']);
  assert.deepEqual(opencodeArgs(orConfig, ['--model=raytrace_openrouter/coder', '--', '--flag']), ['--model', 'raytrace_openrouter/qwen/qwen3-coder', '--', '--flag']);
});

test('OpenCode tool-call normalization covers built-in tools, SSE streams, and routing', () => {
  assert.equal(OPENCODE_TOOL_MAP.bash, 'Bash');
  assert.equal(normalizeOpenCodeToolName('read'), 'Read');
  assert.equal(normalizeOpenCodeToolName('edit'), 'Edit');
  assert.equal(normalizeOpenCodeToolName('patch'), 'apply_patch');
  assert.equal(normalizeOpenCodeToolName('list'), 'LS');
  assert.equal(normalizeOpenCodeToolName('custom_mcp_tool'), 'custom_mcp_tool');

  const normalizedEdit = normalizeOpenCodeToolArgs('Edit', {
    filePath: '/workspace/src/app.mjs',
    oldString: 'foo()',
    newString: 'bar()',
  });
  assert.equal(normalizedEdit.argsObject.file_path, '/workspace/src/app.mjs');
  assert.equal(normalizedEdit.argsObject.old_string, 'foo()');
  assert.equal(normalizedEdit.argsObject.new_string, 'bar()');

  const nativeOp = nativeFileOperation('edit', { filePath: '/workspace/src/app.mjs' });
  assert.deepEqual(nativeOp, { op: 'wrote', path: '/workspace/src/app.mjs', text: '/workspace/src/app.mjs' });
  assert.equal(callKind('edit'), 'file');
  assert.equal(callKind('webfetch'), 'agent');
  assert.equal(callKind('Bash'), 'command');
  assert.equal(callCategory('bash', { command: 'npm test' }).category, 'test');
  assert.equal(callCategory('read', { filePath: '/workspace/src/app.mjs' }).category, 'read');
  assert.equal(callCategory('webfetch', { url: 'https://example.com' }).category, 'web');

  // Chat Completions SSE folding
  const sseChunks = [
    `data: ${JSON.stringify({ id: 'chatcmpl-1', model: 'gpt-5', choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_oc_1', type: 'function', function: { name: 'read', arguments: '{"filePath":' } }] } }] })}\n\n`,
    `data: ${JSON.stringify({ id: 'chatcmpl-1', model: 'gpt-5', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"/workspace/app.ts"}' } }] } }] })}\n\n`,
    `data: ${JSON.stringify({ id: 'chatcmpl-1', model: 'gpt-5', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 120, completion_tokens: 18 } })}\n\n`,
    'data: [DONE]\n\n',
  ].join('');
  assert.equal(isOpenCodeRequest({ headers: { 'x-raytace-agent': 'opencode' }, payload: {} }), true);
  assert.equal(isOpenCodeRequest({ headers: {}, payload: { tools: [{ type: 'function', function: { name: 'bash' } }, { type: 'function', function: { name: 'read' } }] } }), true);

  const normalizedChat = normalizeOpenCodeExchange({
    event_type: 'model.exchange',
    session_id: 'rtp-chat-1',
    provider: 'openai',
    route: '/v1/chat/completions',
    method: 'POST',
    request: {
      headers: { 'x-raytace-agent': 'opencode' },
      payload: {
        model: 'gpt-5',
        messages: [
          { role: 'system', content: 'System prompt' },
          { role: 'user', content: 'Read app.ts' },
        ],
        tools: [{ type: 'function', function: { name: 'read', parameters: { type: 'object' } } }],
      },
    },
    response: { status: 200, headers: { 'content-type': 'text/event-stream' }, payload: sseChunks },
  });
  assert.equal(isOpenCodeExchange(normalizedChat), true);
  assert.equal(normalizedChat.agent_name, 'opencode');
  assert.equal(normalizedChat.request.payload.instructions, 'System prompt');
  assert.equal(normalizedChat.request.payload.input[0].content[0].text, 'Read app.ts');
  const [toolOut] = normalizedChat.response.payload.output;
  assert.equal(toolOut.type, 'function_call');
  assert.equal(toolOut.name, 'Read');
  assert.deepEqual(JSON.parse(toolOut.arguments).file_path, '/workspace/app.ts');
  assert.equal(normalizedChat.response.payload.usage.input_tokens, 120);
  assert.equal(normalizedChat.response.payload.usage.output_tokens, 18);

  // Anthropic Messages SSE folding
  const anthropicSse = [
    `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_1', model: 'claude-sonnet-4', usage: { input_tokens: 90 } } })}\n\n`,
    `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_oc_1', name: 'bash', input: {} } })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"command":"ls -la"}' } })}\n\n`,
    `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`,
    `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 24 } })}\n\n`,
    'event: message_stop\ndata: {"type":"message_stop"}\n\n',
  ].join('');
  const normalizedAnthropic = normalizeOpenCodeExchange({
    event_type: 'model.exchange',
    session_id: 'rtp-ant-1',
    provider: 'anthropic',
    route: '/v1/messages',
    method: 'POST',
    request: {
      headers: { 'x-raytace-agent': 'opencode' },
      payload: { model: 'claude-sonnet-4', messages: [{ role: 'user', content: 'List files' }] },
    },
    response: { status: 200, headers: { 'content-type': 'text/event-stream' }, payload: anthropicSse },
  });
  assert.equal(normalizedAnthropic.response.payload.output[0].name, 'Bash');
  assert.equal(JSON.parse(normalizedAnthropic.response.payload.output[0].arguments).command, 'ls -la');

  // Native openrouter prefix routing strips /openrouter prefix and internal x-raytace-* headers
  const routed = routeRequest(
    { mode: 'native', upstreams: { openai: 'https://api.openai.com', anthropic: 'https://api.anthropic.com', openrouter: 'https://openrouter.ai/api' } },
    {
      url: '/openrouter/v1/chat/completions?foo=1',
      headers: {
        authorization: 'Bearer or-user-key',
        'x-raytace-agent': 'opencode',
        'x-raytace-sandbox-token': 'secret-sbx',
      },
    },
    Buffer.from('{}'),
  );
  assert.equal(routed.provider, 'openrouter');
  assert.equal(routed.url, 'https://openrouter.ai/api/v1/chat/completions?foo=1');
  assert.equal(routed.headers['x-raytace-agent'], undefined);
  assert.equal(routed.headers['x-raytace-sandbox-token'], undefined);

  const normalizedCall = normalizeOpenCodeToolCall({ id: 'c1', name: 'grep', arguments: { pattern: 'TODO', path: 'src' } });
  assert.equal(normalizedCall.name, 'Grep');
  assert.equal(normalizedCall.call_id, 'c1');
});

test('Recorded OpenCode session fixture persists prompts, canonical tools, and links runtime attribution', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'raytrace-opencode-store-'));
  const store = openEvidenceStore(join(dir, 'evidence.db'));
  t.after(() => {
    try { store.close(); } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
  });

  const sessionId = 'rtp-' + '2'.repeat(32);
  const containerId = 'b'.repeat(64);
  const fixture = makeRecordedOpenCodeSession();
  const { exchanges, toolResults } = exchangesFromOpenCodeSession(fixture, { sessionId });

  assert.equal(exchanges.length, 4);
  assert.equal(toolResults.size, 10);
  for (const exchange of exchanges) {
    store.recordExchange(exchange);
  }

  const bashTurn = exchanges[2];
  const bashCall = bashTurn.response.payload.output.find((item) => item.name === 'Bash');
  assert.ok(bashCall);
  const tBash = Date.parse(bashTurn.timestamp) + 200;

  // Record a container exec_succeeded + child test process + file/network runtime facts
  const parentExec = store.recordProcessStart({
    containerId,
    projectId: sessionId,
    startedMs: tBash,
    raw: {
      event_id: 101,
      kind: 'exec_succeeded',
      pid: 4100,
      ppid: 1,
      argv: ['/bin/sh', '-c', 'node --test test/auth.test.ts'],
      container_id: containerId,
      process_start_ns: NS(tBash),
      timestamp_ns: NS(tBash),
      cwd: '/workspace',
    },
  });
  store.recordProcessStart({
    containerId,
    projectId: sessionId,
    startedMs: tBash + 40,
    raw: {
      event_id: 102,
      kind: 'exec_succeeded',
      pid: 4101,
      ppid: 4100,
      argv: ['node', '--test', 'test/auth.test.ts'],
      container_id: containerId,
      process_start_ns: NS(tBash + 40),
      timestamp_ns: NS(tBash + 40),
      cwd: '/workspace',
    },
  });
  store.recordProcessExit({
    containerId,
    projectId: sessionId,
    endedMs: tBash + 300,
    exit_code: 0,
    raw: {
      event_id: 103,
      kind: 'process_exit',
      pid: 4101,
      ppid: 4100,
      container_id: containerId,
      process_start_ns: NS(tBash + 40),
      timestamp_ns: NS(tBash + 300),
      exit_code: 0,
    },
  });
  store.recordProcessExit({
    containerId,
    projectId: sessionId,
    endedMs: tBash + 320,
    exit_code: 0,
    raw: {
      event_id: 104,
      kind: 'process_exit',
      pid: 4100,
      ppid: 1,
      container_id: containerId,
      process_start_ns: NS(tBash),
      timestamp_ns: NS(tBash + 320),
      exit_code: 0,
    },
  });

  assert.ok(parentExec?.eventId);
  await attributeLateProcesses(store, sessionId, () => {});
  await attributeLateProcesses(store, sessionId, () => {});

  const sessionRow = store.db.prepare('SELECT agent_name FROM agent_sessions WHERE external_session_id = ?').get(sessionId);
  assert.equal(sessionRow?.agent_name, 'opencode');

  const rows = store.divergence([bashTurn.span_id]);
  const attributedBash = rows.find((row) => row.call_id === bashCall.call_id);
  assert.ok(attributedBash);
  assert.equal(attributedBash.outcome, 'as_proposed');
  assert.equal(attributedBash.pid, 4100);
  assert.equal(attributedBash.descendant_count, 1);

  const descendants = store.descendants([bashTurn.span_id]);
  assert.equal(descendants.length, 1);
  assert.equal(descendants[0].pid, 4101);
  assert.deepEqual(descendants[0].argv, ['node', '--test', 'test/auth.test.ts']);

  const dbWithFacts = {
    ...store,
    activityFactsForCalls: async (callIds) => new Map([
      ...(callIds.includes('oc_call_read') ? [['oc_call_read', [{ kind: 'file', subject: 'src/auth.ts', effect: 'read', call_from: 'tool_report', pid: 4100, process: 'opencode' }]]] : []),
      ...(callIds.includes('oc_call_edit') ? [['oc_call_edit', [{ kind: 'file', subject: 'src/auth.ts', effect: 'changed', call_from: 'tool_report', pid: 4100, process: 'opencode' }]]] : []),
      ...(callIds.includes('oc_call_fetch') ? [['oc_call_fetch', [{ kind: 'network', subject: 'docs.example.test:443', effect: 'connect', call_from: null, pid: 4100, process: 'opencode' }]]] : []),
    ]),
  };

  const traces = await readTraces(dbWithFacts, { includeHistory: true });
  assert.equal(traces.length, 3);
  assert.equal(traces.flatMap((tr) => tr.requests).length, 4);
  for (const tr of traces) {
    assert.equal(tr.sandboxId, sessionId);
  }
  assert.match(traces[0].promptRaw, /timeout bug in src\/auth\.ts/);

  const verifications = traces.flatMap((tr) => tr.callVerifications);
  const canonicalNames = verifications.map((c) => c.name);
  for (const expected of ['LS', 'Glob', 'Grep', 'Read', 'Edit', 'Write', 'apply_patch', 'TodoWrite', 'WebFetch', 'Bash']) {
    assert.ok(canonicalNames.includes(expected), `missing canonical tool ${expected} in ${canonicalNames.join(', ')}`);
  }

  const verifiedBash = verifications.find((c) => c.call_id === 'oc_call_bash');
  assert.equal(verifiedBash.verified, true);
  assert.equal(verifiedBash.kernel_confirmed, true);
  assert.equal(verifiedBash.descendant_count, 1);
  assert.deepEqual(verifiedBash.descendants[0].argv, ['node', '--test', 'test/auth.test.ts']);

  const verifiedEdit = verifications.find((c) => c.call_id === 'oc_call_edit');
  assert.equal(verifiedEdit.verified, true);
  assert.equal(verifiedEdit.file_confirmed, true);
  assert.equal(verifiedEdit.source, 'file_fact');

  const verifiedFetch = verifications.find((c) => c.call_id === 'oc_call_fetch');
  assert.equal(verifiedFetch.verified, true);
  assert.equal(verifiedFetch.source, 'activity_fact');
});

test('Live proxy + sandbox bridge captures OpenCode Chat Completions SSE and Messages calls', { timeout: 20_000 }, async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'raytrace-opencode-proxy-'));

  const upstreamRequests = [];
  const upstream = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    upstreamRequests.push({ url: req.url, headers: { ...req.headers }, body: JSON.parse(raw) });
    if (req.url.startsWith('/v1/messages')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'msg_live_oc_1',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4',
        content: [{ type: 'tool_use', id: 'toolu_live_oc', name: 'edit', input: { filePath: '/workspace/a.js', oldString: '1', newString: '2' } }],
        stop_reason: 'tool_use',
        usage: { input_tokens: 55, output_tokens: 22 },
      }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end([
      `data: ${JSON.stringify({ id: 'chatcmpl-live', model: 'qwen/qwen3-coder', choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_live_bash', type: 'function', function: { name: 'bash', arguments: '{"command":"pwd"}' } }] } }] })}\n\n`,
      `data: ${JSON.stringify({ id: 'chatcmpl-live', model: 'qwen/qwen3-coder', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 40, completion_tokens: 15 } })}\n\n`,
      'data: [DONE]\n\n',
    ].join(''));
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');

  const bridgePort = await freePort();
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'proxy/raytace-proxy.mjs'], {
    cwd: ROOT,
    env: {
      ...process.env,
      RAYTACE_PORT: '0',
      RAYTRACE_BRIDGE_PORT: String(bridgePort),
      RAYTACE_PROVIDER: 'native',
      RAYTACE_DATA_DIR: dataDir,
      RAYTACE_STORE: join(dataDir, 'events.jsonl'),
      RAYTACE_OPENAI_UPSTREAM: `http://127.0.0.1:${upstream.address().port}`,
      RAYTACE_ANTHROPIC_UPSTREAM: `http://127.0.0.1:${upstream.address().port}`,
      RAYTACE_OPENROUTER_UPSTREAM: `http://127.0.0.1:${upstream.address().port}/api`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit');
  t.after(async () => {
    try {
      child.stdout?.destroy();
      child.stderr?.destroy();
      if (child.exitCode === null) {
        child.kill('SIGTERM');
        await Promise.race([exited, new Promise((r) => setTimeout(r, 1500))]);
        if (child.exitCode === null) child.kill('SIGKILL');
      }
      await exited;
    } finally {
      upstream.closeAllConnections();
      await new Promise((r) => upstream.close(r));
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  const proxyUrl = await new Promise((resolve, reject) => {
    child.stdout.on('data', (chunk) => {
      const m = String(chunk).match(/http:\/\/127\.0\.0\.1:\d+/);
      if (m) resolve(m[0]);
    });
    child.stderr.on('data', (chunk) => reject(new Error(String(chunk))));
    child.on('exit', (code) => reject(new Error(`Proxy exited unexpectedly: ${code}`)));
  });

  const apiToken = readToken(dataDir);
  const sessionId = 'rtp-' + '3'.repeat(32);

  // 1. Direct OpenCode Chat Completions SSE request through proxy
  const chatRes = await fetch(`${proxyUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${apiToken}`,
      'x-raytace-session-id': sessionId,
      'x-raytace-session-started-at': '2026-01-01T00:00:00.000Z',
      'x-raytace-agent': 'opencode',
    },
    body: JSON.stringify({
      model: 'gpt-5',
      stream: true,
      messages: [{ role: 'user', content: 'Print working directory' }],
      tools: [{ type: 'function', function: { name: 'bash', parameters: { type: 'object' } } }],
    }),
  });
  assert.equal(chatRes.status, 200);
  assert.match(await chatRes.text(), /call_live_bash/);

  // 2. Sandbox-bridge forwarded Anthropic Messages call backed by dataDir/sandboxes.json
  const sandboxId = 'rtp-' + '4'.repeat(32);
  const sbxToken = 'sbx-secret-token-' + 'a'.repeat(32);
  writeFileSync(join(dataDir, 'sandboxes.json'), JSON.stringify({
    [sandboxId]: { token: sbxToken, created: '2026-01-01T00:00:00.000Z', agent: 'opencode' },
  }));

  let bridgeRes;
  for (let attempt = 0; attempt < 25; attempt += 1) {
    try {
      bridgeRes = await fetch(`http://127.0.0.1:${bridgePort}/v1/messages`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': 'user-anthropic-key',
          'anthropic-version': '2023-06-01',
          'x-raytace-sandbox-token': sbxToken,
          'x-raytace-agent': 'opencode',
        },
        body: JSON.stringify({
          model: 'claude-sonnet-4',
          messages: [{ role: 'user', content: 'Edit a.js' }],
        }),
      });
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 40));
    }
  }
  assert.ok(bridgeRes, 'sandbox bridge did not respond');
  assert.equal(bridgeRes.status, 200);
  await bridgeRes.json();

  // Internal x-raytace-* headers must never leak upstream
  assert.equal(upstreamRequests.length, 2);
  for (const req of upstreamRequests) {
    assert.equal(req.headers['x-raytace-agent'], undefined);
    assert.equal(req.headers['x-raytace-sandbox-token'], undefined);
    assert.equal(req.headers['x-raytace-session-id'], undefined);
  }

  const { traces } = await fetch(`${proxyUrl}/raytace/traces?scope=history`, {
    headers: { authorization: `Bearer ${apiToken}` },
  }).then((r) => r.json());
  const sandboxIds = new Set(traces.map((tr) => tr.sandboxId).filter(Boolean));
  assert.ok(sandboxIds.has(sessionId));
  assert.ok(sandboxIds.has(sandboxId));
  const callNames = traces.flatMap((tr) => (tr.callVerifications ?? []).map((c) => c.name));
  assert.ok(callNames.includes('Bash'));
  assert.ok(callNames.includes('Edit'));
});
