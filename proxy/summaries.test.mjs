import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  stripBoilerplate,
  excerpt,
  compactExchange,
  summaryRequest,
  parseSummary,
  localSummaryRequest,
  formatLocalSummary,
  rulesOnlySummary,
  rulesSummaryRequest,
} from './summaries.mjs';

test('stripBoilerplate removes timestamps, pid/hostname lines and ANSI codes', () => {
  const raw = 'pid: 4821\nhostname: worker-3\n2026-09-10T12:00:00.123Z started\n\x1b[32mok\x1b[0m\nreal output line';
  const stripped = stripBoilerplate(raw);
  assert.ok(!stripped.includes('pid:'));
  assert.ok(!stripped.includes('hostname:'));
  assert.ok(!stripped.includes('2026-09-10T12:00:00'));
  assert.ok(!stripped.includes('\x1b['));
  assert.ok(stripped.includes('real output line'));
});

test('excerpt keeps content under budget and prioritizes error lines', () => {
  const long = Array.from({ length: 200 }, (_, i) => `line ${i} did something fine`).join('\n');
  const withError = `${long}\nTraceback: something broke here\n${long}`;
  const bounded = excerpt(withError, 200);
  assert.ok(bounded.length <= 220); // a little slack for the error-only path
  assert.ok(bounded.includes('Traceback'));
});

test('excerpt falls back to head+tail when there is no error', () => {
  const long = Array.from({ length: 200 }, (_, i) => `line ${i}`).join('\n');
  const bounded = excerpt(long, 100);
  assert.ok(bounded.length <= 110);
  assert.ok(bounded.startsWith('line 0'));
  assert.ok(bounded.includes('line 199') || bounded.includes('…'));
});

test('compactExchange pulls the decision label and the latest tool result only', () => {
  const entry = {
    payload: { model: 'gpt', input: [
      { role: 'user', type: 'message', content: 'do the thing' },
      { type: 'function_call_output', call_id: 'c1', output: 'pid: 100\nold result' },
      { type: 'function_call_output', call_id: 'c2', output: 'pid: 200\nfresh result: build succeeded' },
    ] },
    response: { status: 'completed', output: [{ type: 'message', content: 'Done.' }] },
  };
  const compacted = compactExchange(entry, 'ex1');
  assert.equal(compacted.decision.label, 'Text answer');
  assert.ok(compacted.seen_before.excerpt.includes('fresh result'));
  assert.ok(!compacted.seen_before.excerpt.includes('pid:'));
  assert.ok(!compacted.seen_before.excerpt.includes('old result'));
});

test('summaryRequest stays within the combined token budget and produces a stable cache key', () => {
  const hugeOutput = 'x'.repeat(20000);
  const entry = {
    payload: { model: 'gpt', input: [
      { type: 'function_call_output', call_id: 'c1', output: hugeOutput },
    ] },
    response: { status: 'completed', output: [{ type: 'message', content: 'ok' }] },
  };
  const { key, payload } = summaryRequest(entry, 'ex1', 'openai/gpt-oss-120b');
  assert.ok(payload.input.length <= 1400 + 50); // MAX_INPUT_CHARS with small slack
  assert.equal(payload.max_output_tokens, 300);
  assert.deepEqual(payload.reasoning, { effort: 'low' });
  const again = summaryRequest(entry, 'ex1', 'openai/gpt-oss-120b');
  assert.equal(key, again.key); // deterministic for identical compacted input+model
});

test('summary input remains bounded and valid JSON for many escaped tool results', () => {
  const entry = { payload: { input: [] }, response: { status: 'completed', output: [] } };
  const results = Array.from({ length: 80 }, (_, i) => ({ from: `tool-${i}`, output: '\\"\n'.repeat(300) }));
  for (const request of [summaryRequest(entry, 'ex', 'model', results).payload.input,
    localSummaryRequest(entry, 'ex', 'model', results).user]) {
    assert.ok(request.length <= 1400, `input was ${request.length} characters`);
    const value = JSON.parse(request);
    assert.ok(value.result.length > 0);
    assert.equal(value.result.length + value.omitted_results, 80);
    assert.equal(value.result[0].from, 'tool-0');
  }
});

test('parseSummary requires a completed response with text', () => {
  assert.throws(() => parseSummary({ status: 'incomplete' }), /incomplete/);
  assert.throws(() => parseSummary({ status: 'completed', output: [] }), /no text/);
  const result = parseSummary({ status: 'completed', output: [{ type: 'message', content: 'It ran the build and it passed.' }], usage: { input_tokens: 10, output_tokens: 5 } });
  assert.equal(result.text, 'It ran the build and it passed.');
  assert.equal(result.generated, true);
});

test('localSummaryRequest isolates cache keys from OpenRouter and formats local summary rows', () => {
  const entry = {
    payload: { model: 'claude-sonnet', input: [] },
    response: { status: 'completed', output: [{ type: 'function_call', call_id: 'c1', name: 'Bash', arguments: '{"command":"npm test"}' }] },
  };
  const ownResults = [{ from: 'Bash', output: '536 passing\n' }];
  const openrouterReq = summaryRequest(entry, 'ex1', 'qwen2.5:7b', ownResults);
  const localReq = localSummaryRequest(entry, 'ex1', 'qwen2.5:7b', ownResults);
  assert.notEqual(localReq.key, openrouterReq.key);
  assert.equal(localReq.maxTokens, 300);
  assert.ok(localReq.system.includes('ONE short, natural sentence'));
  assert.ok(localReq.user.includes('536 passing'));

  const formatted = formatLocalSummary({ text: '  All   536 tests passed. ', usage: { input_tokens: 20, output_tokens: 6 } }, 'qwen2.5:7b');
  assert.deepEqual(formatted, {
    text: 'All 536 tests passed.',
    generated: true,
    backend: 'local',
    model: 'qwen2.5:7b',
    reported_cost: 0,
    usage: { input_tokens: 20, output_tokens: 6 },
  });
  assert.throws(() => formatLocalSummary({ text: '   ' }, 'qwen2.5:7b'), /empty/);
});

test('rulesOnlySummary and rulesSummaryRequest build deterministic zero-model summaries', () => {
  const okEntry = {
    payload: { model: 'gpt', input: [] },
    response: { status: 'completed', output: [{ type: 'function_call', call_id: 'c1', name: 'Read', arguments: '{}' }] },
  };
  const okSummary = rulesOnlySummary(okEntry, 'ex1', [{ from: 'Read', output: 'Updated src/commands.mjs cleanly' }]);
  assert.equal(okSummary.backend, 'rules');
  assert.equal(okSummary.generated, false);
  assert.equal(okSummary.reported_cost, 0);
  assert.match(okSummary.text, /Used Read touching src\/commands\.mjs\./);

  const readWithErrorCode = rulesOnlySummary(okEntry, 'ex1b', [
    { from: 'Read', output: 'if (!x) throw new Error("missing url in src/commands.mjs");' },
  ]);
  assert.doesNotMatch(readWithErrorCode.text, /Hit an issue/);
  assert.match(readWithErrorCode.text, /Used Read touching src\/commands\.mjs\./);

  const errSummary = rulesOnlySummary(okEntry, 'ex2', [{ from: 'Bash', output: 'ok\nError: missing file foo.mjs\ndone' }]);
  assert.match(errSummary.text, /Hit an issue in Bash: Error: missing file foo\.mjs/);

  const req = rulesSummaryRequest(okEntry, 'ex1', [{ from: 'Read', output: 'ok' }]);
  assert.ok(req.key);
  assert.equal(req.summary.model, 'rules');
});
