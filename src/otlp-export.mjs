import { createHash } from 'node:crypto';

// OTLP/JSON uses hexadecimal IDs and decimal strings for 64-bit integers.
const id = (value, length) => createHash('sha256').update(value).digest('hex').slice(0, length);
const time = (value, fallback) => {
  const ms = Date.parse(value);
  return String(BigInt(Number.isFinite(ms) && ms >= 0 ? ms : fallback) * 1000000n);
};
const attrs = (values) => Object.entries(values).filter(([, value]) => value != null && (typeof value !== 'number' || Number.isFinite(value))).map(([key, value]) => ({
  key, value: typeof value === 'boolean' ? { boolValue: value } : typeof value === 'number' ? (Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value }) : { stringValue: String(value) },
}));
const parseRaw = (raw) => { try { const value = typeof raw === 'string' ? JSON.parse(raw) : raw; return value && typeof value === 'object' ? value : {}; } catch { return {}; } };

export function formatTraceOtlp(trace) {
  const traceId = id(`trace:${trace.id}`, 32);
  const rootId = id(`root:${trace.id}`, 16);
  const fallback = Number.isFinite(Date.parse(trace.startedAt)) ? Math.max(0, Date.parse(trace.startedAt)) : 0;
  const span = (spanId, parentSpanId, name, start, end, attributes, events = []) => {
    const startTimeUnixNano = time(start, fallback);
    const endTime = time(end || start, fallback);
    return { traceId, spanId, ...(parentSpanId ? { parentSpanId } : {}), name, kind: 1,
      startTimeUnixNano, endTimeUnixNano: BigInt(endTime) < BigInt(startTimeUnixNano) ? startTimeUnixNano : endTime,
      attributes: attrs(attributes), ...(events.length ? { events } : {}) };
  };
  const spans = [span(rootId, null, 'raytrace session', trace.startedAt, trace.endedAt, { 'raytrace.trace.id': trace.id, 'raytrace.status': trace.status })];
  const requestIds = new Map();
  for (const [index, request] of (trace.requests ?? []).entries()) {
    const spanId = id(`request:${trace.id}:${index}:${request.id}`, 16);
    requestIds.set(request.id, spanId);
    spans.push(span(spanId, rootId, `chat ${request.model || 'unknown'}`, request.startedAt, request.completedAt, {
      'gen_ai.operation.name': 'chat', 'gen_ai.provider.name': trace.provider, 'gen_ai.request.model': request.model,
      'gen_ai.usage.input_tokens': request.input_tokens, 'gen_ai.usage.output_tokens': request.output_tokens,
      'raytrace.cost.usd': request.cost,
    }));
  }
  const verifications = new Map((trace.callVerifications ?? []).map((entry) => [`${entry.exchange_id ?? ''}:${entry.call_id}`, entry]));
  for (const [index, event] of (trace.events ?? []).entries()) {
    if (!event.title?.startsWith('Tool call:')) continue;
    const raw = parseRaw(event.raw);
    const callId = raw.call_id ?? raw.id;
    const verification = verifications.get(`${event.exchange_id ?? ''}:${callId}`);
    const evidence = [];
    if (verification?.pid != null || verification?.exec_id != null) {
      evidence.push({ name: 'runtime.process', timeUnixNano: time(verification.started_at || event.time, fallback), attributes: attrs({
        'process.pid': verification.pid, 'raytrace.exec.id': verification.exec_id, 'process.exit.code': verification.exit_code,
      }) });
    }
    if (verification?.file_confirmed) evidence.push({ name: 'runtime.file.observed', timeUnixNano: time(event.time, fallback), attributes: [] });
    for (const change of verification?.snapshot?.changes ?? []) {
      evidence.push({ name: 'runtime.file.change', timeUnixNano: time(verification.snapshot.taken_at || event.time, fallback), attributes: attrs({
        'file.path': change.path, 'raytrace.file.status': change.status, 'raytrace.file.additions': change.added, 'raytrace.file.deletions': change.removed,
      }) });
    }
    for (const fact of verification?.activity ?? []) {
      if (!['file', 'network', 'dns'].includes(fact.kind)) continue;
      evidence.push({ name: `runtime.${fact.kind}`, timeUnixNano: time(fact.timestamp || event.time, fallback), attributes: attrs({
        'raytrace.activity.subject': fact.subject, 'raytrace.activity.effect': fact.effect, 'process.pid': fact.pid,
      }) });
    }
    spans.push(span(id(`tool:${trace.id}:${index}:${callId}`, 16), requestIds.get(event.exchange_id) || rootId,
      `execute_tool ${raw.name || event.title.slice(11).trim()}`, verification?.started_at || event.time, verification?.ended_at || verification?.started_at || event.time,
      { 'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': raw.name || event.title.slice(11).trim(), 'gen_ai.tool.call.id': callId,
        'raytrace.verified': verification?.verified, 'raytrace.runtime.status': verification?.status }, evidence));
  }
  return JSON.stringify({ resourceSpans: [{ resource: { attributes: attrs({ 'service.name': 'raytrace' }) }, scopeSpans: [{ scope: { name: 'raytrace.export' }, spans }] }] }, null, 2);
}

export async function sendOtlp(content, endpoint) {
  const url = new URL(endpoint);
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('OTLP endpoint must use HTTP or HTTPS');
  const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: content, signal: AbortSignal.timeout(10000) });
  if (!response.ok) throw new Error(`OTLP endpoint returned HTTP ${response.status}`);
  const result = await response.text();
  if (result) {
    let parsed;
    try { parsed = JSON.parse(result); } catch { throw new Error('OTLP endpoint returned invalid JSON'); }
    if (Number(parsed.partialSuccess?.rejectedSpans) > 0) throw new Error(`OTLP endpoint rejected ${parsed.partialSuccess.rejectedSpans} spans: ${parsed.partialSuccess.errorMessage || 'no reason provided'}`);
  }
}
