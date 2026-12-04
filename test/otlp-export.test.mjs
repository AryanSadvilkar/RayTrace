import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { formatTraceOtlp, sendOtlp } from '../src/otlp-export.mjs';

const sample = {
  id: 'turn-1', provider: 'anthropic', startedAt: '2026-01-01T00:00:00Z', endedAt: '2026-01-01T00:00:03Z',
  requests: [{ id: 'req-1', model: 'test-model', startedAt: '2026-01-01T00:00:00Z', completedAt: '2026-01-01T00:00:01Z', input_tokens: 12, output_tokens: 4, cost: 0.025 }],
  events: [{ title: 'Tool call: bash', exchange_id: 'req-1', time: '2026-01-01T00:00:01Z', raw: JSON.stringify({ call_id: 'call-1', name: 'bash', arguments: 'private command' }) }],
  callVerifications: [{ exchange_id: 'req-1', call_id: 'call-1', verified: true, pid: 42, exit_code: 0, started_at: '2026-01-01T00:00:01Z', ended_at: '2026-01-01T00:00:02Z', file_confirmed: true,
    snapshot: { taken_at: '2026-01-01T00:00:02Z', changes: [{ path: 'src/a.js', status: 'M', added: 3, removed: 1 }] },
    activity: [{ kind: 'network', subject: 'example.com:443', effect: 'connect' }] }],
};

test('exports linked OTLP spans with semantic attributes and observed process evidence', () => {
  const text = formatTraceOtlp(sample);
  const spans = JSON.parse(text).resourceSpans[0].scopeSpans[0].spans;
  const [root, request, tool] = spans;
  assert.match(root.traceId, /^[a-f0-9]{32}$/);
  assert.equal(request.parentSpanId, root.spanId);
  assert.equal(tool.parentSpanId, request.spanId);
  assert.ok(spans.every((s) => s.traceId === root.traceId && /^[a-f0-9]{16}$/.test(s.spanId)));
  assert.deepEqual(request.attributes.find((a) => a.key === 'gen_ai.usage.input_tokens').value, { intValue: '12' });
  assert.equal(request.startTimeUnixNano, '1767225600000000000');
  assert.deepEqual(tool.events.map((e) => e.name), ['runtime.process', 'runtime.file.observed', 'runtime.file.change', 'runtime.network']);
  assert.deepEqual(tool.events[2].attributes.find((a) => a.key === 'file.path').value, { stringValue: 'src/a.js' });
  assert.deepEqual(tool.events[3].attributes.find((a) => a.key === 'raytrace.activity.subject').value, { stringValue: 'example.com:443' });
  assert.doesNotMatch(text, /private command/);
  assert.equal(formatTraceOtlp(sample), text);
});

test('scopes reused call IDs to their exchange and clamps reversed timestamps', () => {
  const trace = { ...sample, requests: [...sample.requests, { ...sample.requests[0], id: 'req-2' }],
    events: [...sample.events, { ...sample.events[0], exchange_id: 'req-2' }],
    callVerifications: [...sample.callVerifications, { exchange_id: 'req-2', call_id: 'call-1', pid: 99,
      started_at: '2026-01-01T00:00:02Z', ended_at: '2026-01-01T00:00:01Z' }] };
  const spans = JSON.parse(formatTraceOtlp(trace)).resourceSpans[0].scopeSpans[0].spans;
  const tools = spans.filter((s) => s.name === 'execute_tool bash');
  assert.deepEqual(tools.map((s) => s.events[0].attributes.find((a) => a.key === 'process.pid').value.intValue), ['42', '99']);
  assert.equal(tools[1].startTimeUnixNano, tools[1].endTimeUnixNano);
});

test('posts OTLP JSON and reports HTTP and partial rejection errors', async (t) => {
  const received = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      received.push({ path: req.url, type: req.headers['content-type'], body });
      res.setHeader('content-type', 'application/json');
      if (req.url === '/error') { res.writeHead(503); res.end('{}'); }
      else if (req.url === '/partial') res.end('{"partialSuccess":{"rejectedSpans":"1","errorMessage":"bad span"}}');
      else res.end('{}');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  const body = formatTraceOtlp(sample);
  await sendOtlp(body, `${endpoint}/v1/traces`);
  assert.deepEqual(received[0], { path: '/v1/traces', type: 'application/json', body });
  await assert.rejects(sendOtlp(body, `${endpoint}/error`), /HTTP 503/);
  await assert.rejects(sendOtlp(body, `${endpoint}/partial`), /rejected 1 spans/);
});
