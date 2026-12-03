/**
 * OpenCode (sst/opencode) adapter: normalizes OpenCode's wire formats (OpenAI
 * Chat Completions, Anthropic Messages, OpenAI Responses, both JSON and SSE)
 * and recorded session exports into RayTrace's canonical `model.exchange` shape.
 *
 * OpenCode's built-in tool names (`bash`, `read`, `write`, `edit`, `patch`,
 * `grep`, `glob`, `list`, `webfetch`, `websearch`, `todowrite`, `todoread`,
 * `task`, `skill`, `question`) and camelCase arguments (`filePath`, `oldString`,
 * `newString`, `patchText`) are mapped to RayTrace's canonical tool-call shape
 * (matching `proxy/claude-code-adapter.mjs` and `proxy/codex.mjs`) so runtime
 * attribution, file facts, search, and the dashboard treat them uniformly.
 */
import { createHash } from 'node:crypto';

export const OPENCODE_TOOL_MAP = Object.freeze({
  bash: 'Bash',
  shell: 'Bash',
  read: 'Read',
  write: 'Write',
  edit: 'Edit',
  patch: 'apply_patch',
  apply_patch: 'apply_patch',
  grep: 'Grep',
  glob: 'Glob',
  list: 'LS',
  ls: 'LS',
  webfetch: 'WebFetch',
  websearch: 'WebSearch',
  todowrite: 'TodoWrite',
  todoread: 'TodoRead',
  task: 'Task',
  skill: 'Skill',
  question: 'AskUserQuestion',
});

const OPENCODE_TOOL_NAMES = new Set(Object.keys(OPENCODE_TOOL_MAP));
const num = (value) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null);

function stableId(...parts) {
  const hex = createHash('sha256').update(parts.join('\0')).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function parseArgsObject(argsRaw) {
  if (argsRaw && typeof argsRaw === 'object' && !Array.isArray(argsRaw)) return { ...argsRaw };
  if (typeof argsRaw === 'string' && argsRaw.trim()) {
    try {
      const parsed = JSON.parse(argsRaw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch { /* raw non-JSON string */ }
  }
  return null;
}

function textContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => (typeof part === 'string' ? part
      : part?.type === 'text' || part?.type === 'input_text' || part?.type === 'output_text' ? (part.text ?? '')
      : part?.type === 'image' || part?.type === 'image_url' ? '[image]'
      : '')).filter(Boolean).join('\n');
  }
  if (content && typeof content === 'object') return JSON.stringify(content);
  return '';
}

/** Maps an OpenCode tool name to RayTrace's canonical tool name. */
export function normalizeOpenCodeToolName(name) {
  const raw = String(name ?? '').trim();
  if (!raw) return 'tool';
  const lower = raw.toLowerCase();
  return Object.hasOwn(OPENCODE_TOOL_MAP, lower) ? OPENCODE_TOOL_MAP[lower] : raw;
}

/**
 * Normalizes OpenCode tool arguments to RayTrace's canonical argument shape
 * (preserving extra fields while ensuring `command`, `file_path`, `pattern`, etc.).
 */
export function normalizeOpenCodeToolArgs(canonicalName, argsRaw) {
  const obj = parseArgsObject(argsRaw);
  if (!obj) {
    if (canonicalName === 'Bash' && typeof argsRaw === 'string') {
      const normalized = { command: argsRaw };
      return { argsObject: normalized, argumentsJson: JSON.stringify(normalized) };
    }
    if (canonicalName === 'apply_patch' && typeof argsRaw === 'string') {
      const normalized = { patch: argsRaw };
      return { argsObject: normalized, argumentsJson: JSON.stringify(normalized) };
    }
    const fallback = argsRaw == null ? {} : { value: argsRaw };
    return { argsObject: fallback, argumentsJson: JSON.stringify(fallback) };
  }

  const out = { ...obj };
  if (canonicalName === 'Bash') {
    const command = out.command ?? out.cmd ?? out.script;
    if (command !== undefined) out.command = command;
  } else if (canonicalName === 'Read' || canonicalName === 'Write' || canonicalName === 'Edit') {
    const filePath = out.file_path ?? out.filePath ?? out.path;
    if (filePath !== undefined) out.file_path = filePath;
    if (canonicalName === 'Edit') {
      if (out.old_string === undefined && out.oldString !== undefined) out.old_string = out.oldString;
      if (out.new_string === undefined && out.newString !== undefined) out.new_string = out.newString;
      if (out.replace_all === undefined && out.replaceAll !== undefined) out.replace_all = out.replaceAll;
    }
  } else if (canonicalName === 'apply_patch') {
    const patch = out.patch ?? out.patchText ?? out.input;
    if (patch !== undefined) out.patch = patch;
  } else if (canonicalName === 'Grep') {
    if (out.path === undefined && out.directory !== undefined) out.path = out.directory;
    if (out.glob === undefined && out.include !== undefined) out.glob = out.include;
  } else if (canonicalName === 'Glob' || canonicalName === 'LS') {
    if (out.path === undefined && out.directory !== undefined) out.path = out.directory;
  }
  return { argsObject: out, argumentsJson: JSON.stringify(out) };
}

/** Normalizes any wire/session tool-call item into a canonical Responses `function_call`. */
export function normalizeOpenCodeToolCall(item, fallbackId = null) {
  const rawName = item?.name ?? item?.function?.name ?? item?.tool ?? 'tool';
  const name = normalizeOpenCodeToolName(rawName);
  const rawArgs = item?.arguments ?? item?.input ?? item?.function?.arguments ?? {};
  const { argumentsJson } = normalizeOpenCodeToolArgs(name, rawArgs);
  const callId = item?.call_id ?? item?.id ?? fallbackId ?? stableId('opencode-call', name, argumentsJson);
  return {
    type: 'function_call',
    call_id: callId,
    name,
    arguments: argumentsJson,
    status: 'completed',
  };
}

function normalizeToolDefinition(tool) {
  if (!tool || typeof tool !== 'object') return tool;
  if (tool.type === 'function' && tool.function && typeof tool.function === 'object') {
    return {
      ...tool,
      name: normalizeOpenCodeToolName(tool.function.name),
      function: { ...tool.function, name: normalizeOpenCodeToolName(tool.function.name) },
    };
  }
  if (typeof tool.name === 'string') {
    return { ...tool, name: normalizeOpenCodeToolName(tool.name) };
  }
  return tool;
}

/** Detects whether an HTTP request / payload originates from OpenCode. */
export function isOpenCodeRequest(req, payload = req?.payload) {
  const agentHeader = String(req?.headers?.['x-raytace-agent'] ?? '').toLowerCase();
  if (agentHeader === 'opencode') return true;
  const ua = String(req?.headers?.['user-agent'] ?? '').toLowerCase();
  if (ua.startsWith('opencode/') || ua === 'opencode') return true;
  if (Array.isArray(payload?.tools) && payload.tools.length) {
    const names = payload.tools.map((t) => String(t?.name ?? t?.function?.name ?? '').toLowerCase()).filter(Boolean);
    const hits = names.filter((n) => OPENCODE_TOOL_NAMES.has(n));
    if (hits.length >= 2 && names.includes('bash')) return true;
  }
  return false;
}

export function isOpenCodeExchange(row) {
  if (!row || typeof row !== 'object') return false;
  if (row.agent_name === 'opencode' || row.source?.kind === 'opencode') return true;
  const reqHeaders = row.request?.headers || {};
  const ua = String(reqHeaders['user-agent'] ?? '').toLowerCase();
  if (ua.startsWith('opencode/') || ua === 'opencode') return true;
  return isOpenCodeRequest({ headers: reqHeaders }, row.request?.payload);
}

// --- Wire format normalization ------------------------------------------------

function chatMessageToInputItems(msg) {
  if (!msg || typeof msg !== 'object') return [];
  if (msg.role === 'system') return [];
  if (msg.role === 'developer') {
    const text = textContent(msg.content).trim();
    return text ? [{ type: 'message', role: 'developer', content: [{ type: 'input_text', text }] }] : [];
  }
  if (msg.role === 'tool') {
    return [{
      type: 'function_call_output',
      call_id: msg.tool_call_id ?? msg.call_id,
      output: textContent(msg.content),
      ...(msg.is_error ? { is_error: true } : {}),
    }];
  }
  if (msg.role === 'assistant') {
    const items = [];
    const text = textContent(msg.content).trim();
    if (text) {
      items.push({ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text }] });
    }
    if (Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls) items.push(normalizeOpenCodeToolCall(tc));
    }
    return items;
  }
  if (msg.role === 'user') {
    const content = msg.content;
    const items = [];
    if (Array.isArray(content)) {
      const nonTool = content.filter((part) => part?.type !== 'tool_result');
      const text = textContent(nonTool).trim();
      if (text) items.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
      for (const part of content) {
        if (part?.type !== 'tool_result') continue;
        items.push({
          type: 'function_call_output',
          call_id: part.tool_use_id ?? part.call_id,
          output: textContent(part.content ?? part.output),
          ...(part.is_error ? { is_error: true } : {}),
        });
      }
      return items;
    }
    const text = textContent(content).trim();
    if (text) items.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
    return items;
  }
  return [];
}

function anthropicAssistantToInputItems(msg) {
  const content = msg?.content;
  if (typeof content === 'string') {
    return content.trim() ? [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: content }] }] : [];
  }
  if (!Array.isArray(content)) return [];
  const items = [];
  for (const block of content) {
    if (block?.type === 'text' && block.text) {
      items.push({ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: block.text }] });
    } else if (block?.type === 'tool_use') {
      items.push(normalizeOpenCodeToolCall(block));
    }
  }
  return items;
}

function normalizeRequestPayload(payload) {
  if (!payload || typeof payload !== 'object') return payload;
  const tools = Array.isArray(payload.tools) ? payload.tools.map(normalizeToolDefinition) : undefined;

  if (Array.isArray(payload.input)) {
    const input = payload.input.map((item) => {
      if (item && /function_call|tool_use|tool_call/i.test(item.type || '') && item.type !== 'function_call_output') {
        return normalizeOpenCodeToolCall(item);
      }
      return item;
    });
    return { ...payload, ...(tools ? { tools } : {}), input };
  }

  if (Array.isArray(payload.messages)) {
    const systemBlocks = [];
    if (payload.system) {
      const sysText = textContent(payload.system).trim();
      if (sysText) systemBlocks.push(sysText);
    }
    const input = [];
    for (const msg of payload.messages) {
      if (msg?.role === 'system') {
        const text = textContent(msg.content).trim();
        if (text) systemBlocks.push(text);
        continue;
      }
      if (msg?.role === 'assistant' && Array.isArray(msg.content) && msg.content.some((b) => b?.type === 'tool_use' || b?.type === 'text' || b?.type === 'thinking')) {
        input.push(...anthropicAssistantToInputItems(msg));
      } else {
        input.push(...chatMessageToInputItems(msg));
      }
    }
    const instructions = payload.instructions ?? (systemBlocks.length ? systemBlocks.join('\n\n') : undefined);
    const { messages: _messages, system: _system, ...rest } = payload;
    return {
      ...rest,
      ...(instructions ? { instructions } : {}),
      ...(tools ? { tools } : {}),
      input,
    };
  }

  return tools ? { ...payload, tools } : payload;
}

function normalizeUsage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const inputTokens = num(raw.input_tokens ?? raw.prompt_tokens);
  const outputTokens = num(raw.output_tokens ?? raw.completion_tokens);
  const cost = num(raw.cost);
  const cacheRead = num(raw.cache_read_input_tokens ?? raw.prompt_tokens_details?.cached_tokens ?? raw.input_tokens_details?.cached_tokens);
  const cacheWrite = num(raw.cache_creation_input_tokens);
  return {
    ...raw,
    ...(inputTokens !== null ? { input_tokens: inputTokens } : {}),
    ...(outputTokens !== null ? { output_tokens: outputTokens } : {}),
    ...(cost !== null ? { cost } : {}),
    ...(cacheRead !== null ? { cache_read_input_tokens: cacheRead } : {}),
    ...(cacheWrite !== null ? { cache_creation_input_tokens: cacheWrite } : {}),
  };
}

function foldChatCompletionEvents(events) {
  let id = null;
  let model = null;
  let finishReason = null;
  let usage = null;
  let text = '';
  let reasoning = '';
  const toolCalls = new Map();

  for (const event of events) {
    if (event.id) id = event.id;
    if (event.model) model = event.model;
    if (event.usage) usage = event.usage;
    const choice = Array.isArray(event.choices) ? event.choices[0] : null;
    if (!choice) continue;
    if (choice.finish_reason) finishReason = choice.finish_reason;
    const delta = choice.delta ?? choice.message ?? {};
    if (typeof delta.content === 'string') text += delta.content;
    if (typeof delta.reasoning_content === 'string') reasoning += delta.reasoning_content;
    else if (typeof delta.reasoning === 'string') reasoning += delta.reasoning;
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const idx = Number.isInteger(tc.index) ? tc.index : toolCalls.size;
        const entry = toolCalls.get(idx) ?? { id: null, name: '', arguments: '' };
        if (tc.id) entry.id = tc.id;
        if (tc.function?.name) entry.name += tc.function.name;
        if (tc.function?.arguments) entry.arguments += tc.function.arguments;
        toolCalls.set(idx, entry);
      }
    }
  }

  const output = [];
  if (reasoning) output.push({ type: 'reasoning', summary: [{ type: 'summary_text', text: reasoning }] });
  if (text) output.push({ type: 'message', role: 'assistant', id: `${id || 'chat'}-0`, status: 'completed', content: [{ type: 'output_text', text }] });
  for (const [idx, tc] of [...toolCalls.entries()].sort((a, b) => a[0] - b[0])) {
    output.push(normalizeOpenCodeToolCall({ id: tc.id, name: tc.name, arguments: tc.arguments }, `call_${idx}`));
  }
  return {
    id,
    model,
    status: 'completed',
    stop_reason: finishReason,
    output,
    usage: normalizeUsage(usage),
  };
}

function foldAnthropicEvents(events) {
  let id = null;
  let model = null;
  let stopReason = null;
  let usage = {};
  const blocks = new Map();

  for (const event of events) {
    if (event.type === 'message_start' && event.message) {
      id = event.message.id ?? id;
      model = event.message.model ?? model;
      if (event.message.usage) usage = { ...usage, ...event.message.usage };
    } else if (event.type === 'content_block_start') {
      const idx = Number.isInteger(event.index) ? event.index : blocks.size;
      const block = event.content_block ?? {};
      blocks.set(idx, {
        type: block.type,
        id: block.id ?? null,
        name: block.name ?? null,
        text: block.text ?? '',
        thinking: block.thinking ?? '',
        inputJson: block.input && Object.keys(block.input).length ? JSON.stringify(block.input) : '',
      });
    } else if (event.type === 'content_block_delta' && event.delta) {
      const idx = Number.isInteger(event.index) ? event.index : 0;
      const entry = blocks.get(idx) ?? { type: 'text', id: null, name: null, text: '', thinking: '', inputJson: '' };
      if (event.delta.type === 'text_delta' && typeof event.delta.text === 'string') entry.text += event.delta.text;
      else if (event.delta.type === 'thinking_delta' && typeof event.delta.thinking === 'string') entry.thinking += event.delta.thinking;
      else if (event.delta.type === 'input_json_delta' && typeof event.delta.partial_json === 'string') entry.inputJson += event.delta.partial_json;
      blocks.set(idx, entry);
    } else if (event.type === 'message_delta') {
      if (event.delta?.stop_reason) stopReason = event.delta.stop_reason;
      if (event.usage) usage = { ...usage, ...event.usage };
    }
  }

  const output = [];
  for (const [idx, block] of [...blocks.entries()].sort((a, b) => a[0] - b[0])) {
    if (block.type === 'thinking' || block.type === 'redacted_thinking') {
      output.push({ type: 'reasoning', summary: block.thinking ? [{ type: 'summary_text', text: block.thinking }] : [] });
    } else if (block.type === 'text' && block.text) {
      output.push({ type: 'message', role: 'assistant', id: `${id || 'msg'}-${idx}`, status: 'completed', content: [{ type: 'output_text', text: block.text }] });
    } else if (block.type === 'tool_use') {
      output.push(normalizeOpenCodeToolCall({ id: block.id, name: block.name, arguments: block.inputJson || '{}' }));
    }
  }
  return {
    id,
    model,
    status: 'completed',
    stop_reason: stopReason,
    output,
    usage: normalizeUsage(usage),
  };
}

function parseSseText(raw) {
  if (typeof raw !== 'string') return null;
  const events = [];
  for (const chunk of raw.split(/\r?\n\r?\n/)) {
    if (!chunk.trim()) continue;
    const dataLines = [];
    for (const line of chunk.split(/\r?\n/)) {
      if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
    }
    if (!dataLines.length) continue;
    const body = dataLines.join('\n').trim();
    if (!body || body === '[DONE]') continue;
    try { events.push(JSON.parse(body)); } catch { /* partial/invalid SSE frame */ }
  }
  return events.length ? { stream: true, events } : null;
}

function normalizeResponsePayload(payload, fallbackModel = null) {
  if (typeof payload === 'string') {
    const sse = parseSseText(payload);
    if (sse) payload = sse;
    else return payload;
  }
  if (!payload || typeof payload !== 'object') return payload;

  if (Array.isArray(payload.output)) {
    const output = payload.output.map((item) => {
      if (item && /function_call|tool_use|tool_call/i.test(item.type || '')) return normalizeOpenCodeToolCall(item);
      return item;
    });
    return {
      ...payload,
      status: payload.status ?? 'completed',
      output,
      ...(payload.usage ? { usage: normalizeUsage(payload.usage) } : {}),
    };
  }

  if (payload.stream && Array.isArray(payload.events)) {
    const isAnthropic = payload.events.some((e) => ['message_start', 'content_block_start', 'message_delta'].includes(e?.type));
    const folded = isAnthropic ? foldAnthropicEvents(payload.events) : foldChatCompletionEvents(payload.events);
    return { ...folded, model: folded.model ?? fallbackModel };
  }

  if (Array.isArray(payload.choices)) {
    const choice = payload.choices[0] ?? {};
    const msg = choice.message ?? {};
    const output = [];
    const reasoning = msg.reasoning_content ?? msg.reasoning;
    if (typeof reasoning === 'string' && reasoning) {
      output.push({ type: 'reasoning', summary: [{ type: 'summary_text', text: reasoning }] });
    }
    const text = textContent(msg.content);
    if (text) {
      output.push({ type: 'message', role: 'assistant', id: `${payload.id || 'chat'}-0`, status: 'completed', content: [{ type: 'output_text', text }] });
    }
    if (Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls) output.push(normalizeOpenCodeToolCall(tc));
    }
    return {
      id: payload.id ?? null,
      model: payload.model ?? fallbackModel,
      status: 'completed',
      stop_reason: choice.finish_reason ?? null,
      output,
      usage: normalizeUsage(payload.usage),
    };
  }

  if (Array.isArray(payload.content)) {
    const output = [];
    for (const [idx, block] of payload.content.entries()) {
      if (block?.type === 'thinking' || block?.type === 'redacted_thinking') {
        output.push({ type: 'reasoning', summary: block.thinking ? [{ type: 'summary_text', text: block.thinking }] : [] });
      } else if (block?.type === 'text' && block.text) {
        output.push({ type: 'message', role: 'assistant', id: `${payload.id || 'msg'}-${idx}`, status: 'completed', content: [{ type: 'output_text', text: block.text }] });
      } else if (block?.type === 'tool_use') {
        output.push(normalizeOpenCodeToolCall(block));
      }
    }
    return {
      id: payload.id ?? null,
      model: payload.model ?? fallbackModel,
      status: 'completed',
      stop_reason: payload.stop_reason ?? null,
      output,
      usage: normalizeUsage(payload.usage),
    };
  }

  return payload;
}

/**
 * Normalizes a captured proxy `model.exchange` row from OpenCode (Chat Completions,
 * Anthropic Messages, or Responses, streamed or JSON) into RayTrace's canonical
 * `model.exchange` shape with normalized tool calls and `agent_name: 'opencode'`.
 */
export function normalizeOpenCodeExchange(exchange) {
  if (!exchange || typeof exchange !== 'object') return exchange;
  const reqPayload = normalizeRequestPayload(exchange.request?.payload ?? null);
  const resPayload = normalizeResponsePayload(exchange.response?.payload ?? null, reqPayload?.model ?? null);
  return {
    ...exchange,
    agent_name: 'opencode',
    request: exchange.request ? { ...exchange.request, payload: reqPayload } : exchange.request,
    response: exchange.response ? { ...exchange.response, payload: resPayload } : exchange.response,
  };
}

// --- Session / transcript fixture adapter ------------------------------------

function toIso(value, fallbackMs) {
  if (typeof value === 'string' && Number.isFinite(Date.parse(value))) return new Date(value).toISOString();
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString();
  return new Date(fallbackMs).toISOString();
}

function sessionToolResultItem(part) {
  const state = part?.state ?? {};
  const callId = part.callID ?? part.call_id ?? part.id;
  const isError = state.status === 'error' || Boolean(state.error);
  const output = isError
    ? String(state.error ?? state.output ?? 'Tool error')
    : typeof state.output === 'string'
      ? state.output
      : JSON.stringify(state.output ?? '');
  const endMs = num(state.time?.end);
  return {
    type: 'function_call_output',
    call_id: callId,
    output,
    ...(isError ? { is_error: true } : {}),
    ...(endMs !== null ? { recorded_at_ms: endMs } : {}),
  };
}

/**
 * Converts a recorded OpenCode session fixture (either an array of wire
 * exchanges or an OpenCode `{ info, messages }` session export) into canonical
 * RayTrace `model.exchange` rows and a `toolResults` map, matching
 * `proxy/claude-code-adapter.mjs`.
 */
export function exchangesFromOpenCodeSession(session, {
  sessionId: filedUnder = null,
  sessionStartedAt = null,
} = {}) {
  if (Array.isArray(session)) {
    const exchanges = session.map((row) => {
      const normalized = normalizeOpenCodeExchange(row);
      return {
        ...normalized,
        ...(filedUnder ? { session_id: filedUnder } : {}),
        ...(sessionStartedAt ? { session_started_at: sessionStartedAt } : {}),
      };
    });
    const toolResults = new Map();
    for (const row of exchanges) {
      for (const item of row.request?.payload?.input ?? []) {
        if (item?.type === 'function_call_output' && item.call_id) {
          toolResults.set(item.call_id, item);
        }
      }
    }
    return { exchanges, toolResults };
  }

  const messages = Array.isArray(session?.messages) ? session.messages : [];
  const rawSessionId = session?.info?.id ?? 'opencode-session';
  const sessionId = filedUnder ?? rawSessionId;
  const firstMs = num(session?.info?.time?.created) ?? num(messages[0]?.info?.time?.created) ?? Date.now();
  const startedAt = sessionStartedAt ?? toIso(firstMs, firstMs);

  const exchanges = [];
  const toolResults = new Map();
  const conversation = [];
  let instructions = null;
  let lastWrittenMs = firstMs;

  for (const entry of messages) {
    const info = entry?.info ?? {};
    const parts = Array.isArray(entry?.parts) ? entry.parts : [];
    const role = info.role ?? entry?.role;

    if (role === 'system') {
      const text = parts.map((p) => p?.text ?? '').filter(Boolean).join('\n\n') || textContent(entry.content);
      if (text.trim()) instructions = instructions ? `${instructions}\n\n${text}` : text;
      continue;
    }

    if (role === 'user') {
      const text = parts.filter((p) => p?.type === 'text').map((p) => p.text ?? '').filter(Boolean).join('\n').trim()
        || textContent(entry.content).trim();
      if (text) {
        conversation.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
      }
      lastWrittenMs = num(info.time?.created) ?? lastWrittenMs;
      continue;
    }

    if (role !== 'assistant') continue;

    const msgId = info.id ?? stableId('opencode-msg', rawSessionId, String(exchanges.length));
    const model = info.modelID ?? info.model ?? null;
    const provider = info.providerID ?? 'opencode';
    const createdMs = num(info.time?.created) ?? lastWrittenMs;
    const completedMs = num(info.time?.completed) ?? createdMs;
    const output = [];
    const resultItems = [];

    for (const [idx, part] of parts.entries()) {
      if (part?.type === 'reasoning' && part.text) {
        output.push({ type: 'reasoning', summary: [{ type: 'summary_text', text: part.text }] });
      } else if (part?.type === 'text' && part.text) {
        output.push({ type: 'message', role: 'assistant', id: `${msgId}-${idx}`, status: 'completed', content: [{ type: 'output_text', text: part.text }] });
      } else if (part?.type === 'tool') {
        const call = normalizeOpenCodeToolCall({
          id: part.callID ?? part.id ?? `${msgId}-tool-${idx}`,
          name: part.tool,
          arguments: part.state?.input ?? part.input ?? {},
        });
        output.push(call);
        if (part.state && (part.state.status === 'completed' || part.state.status === 'error' || part.state.output !== undefined)) {
          const resultItem = sessionToolResultItem({ ...part, callID: call.call_id });
          resultItems.push(resultItem);
          toolResults.set(call.call_id, resultItem);
        }
      }
    }

    const tokens = info.tokens ?? null;
    const usage = tokens ? {
      input_tokens: (num(tokens.input) ?? 0) + (num(tokens.cache?.read) ?? 0) + (num(tokens.cache?.write) ?? 0),
      output_tokens: num(tokens.output) ?? 0,
      ...(num(tokens.cache?.read) !== null ? { cache_read_input_tokens: num(tokens.cache.read) } : {}),
      ...(num(tokens.cache?.write) !== null ? { cache_creation_input_tokens: num(tokens.cache.write) } : {}),
      ...(num(info.cost) !== null ? { cost: num(info.cost) } : {}),
    } : null;

    const route = provider === 'anthropic' ? '/v1/messages' : '/v1/chat/completions';
    exchanges.push({
      event_type: 'model.exchange',
      session_id: sessionId,
      session_started_at: startedAt,
      agent_session_id: rawSessionId,
      agent_name: 'opencode',
      trace_id: stableId('opencode-trace', rawSessionId, msgId),
      span_id: stableId('opencode-span', rawSessionId, msgId),
      parent_span_id: null,
      timestamp: toIso(createdMs, createdMs),
      completed_at: toIso(completedMs, completedMs),
      provider,
      route,
      method: 'POST',
      metrics: {
        input: usage?.input_tokens ?? null,
        output: usage?.output_tokens ?? null,
        cost: provider === 'openrouter' ? (num(info.cost) ?? null) : null,
        durationMs: Math.max(0, completedMs - createdMs),
      },
      source: { kind: 'opencode', version: session?.info?.version ?? null, message_id: msgId },
      request: {
        headers: null, bytes: null, sha256: null,
        payload: { model, ...(instructions ? { instructions } : {}), input: structuredClone(conversation) },
      },
      response: {
        status: 200, headers: null, bytes: null, sha256: null,
        payload: { id: msgId, model, status: 'completed', stop_reason: output.some((i) => i.type === 'function_call') ? 'tool_calls' : 'stop', output, usage },
      },
    });

    conversation.push(...output.filter((item) => item.type !== 'reasoning'));
    conversation.push(...resultItems);
    lastWrittenMs = completedMs;
  }

  return { exchanges, toolResults };
}
