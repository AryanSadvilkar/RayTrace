/**
 * Gemini CLI (`@google/gemini-cli`) adapter: normalizes Gemini REST/SSE wire
 * formats (`generateContent` / `streamGenerateContent` over `/v1beta/models/...`
 * or `/v1/models/...`, plus OpenAI-compatible payloads) and recorded Gemini CLI
 * session payloads into RayTrace's canonical `model.exchange` shape.
 *
 * Gemini CLI's built-in tool names (`run_shell_command`, `shell`, `read_file`,
 * `write_file`, `edit_file`, `replace`, `list_directory`, `glob`, `grep`,
 * `search_file_content`, `web_fetch`, `google_web_search`, `write_todos`,
 * `save_memory`) are mapped to RayTrace's canonical tool-call shape so
 * runtime attribution, file-access policy checks, call assessment, trace views,
 * exports, and PR reports work uniformly.
 */
import { createHash } from 'node:crypto';

export const GEMINI_TOOL_MAP = Object.freeze({
  run_shell_command: 'Bash',
  shell: 'Bash',
  bash: 'Bash',
  run_command: 'Bash',
  execute_command: 'Bash',
  command_status: 'BashOutput',
  send_command_input: 'BashOutput',
  read_terminal: 'BashOutput',
  read_file: 'Read',
  read_many_files: 'Read',
  view_file: 'Read',
  view_file_outline: 'Read',
  view_code_item: 'Read',
  write_file: 'Write',
  write_to_file: 'Write',
  edit_file: 'Edit',
  replace: 'Edit',
  replace_file_content: 'Edit',
  multi_replace_file_content: 'Edit',
  list_directory: 'LS',
  list_dir: 'LS',
  ls: 'LS',
  glob: 'Glob',
  find_by_name: 'Glob',
  grep: 'Grep',
  search_file_content: 'Grep',
  grep_search: 'Grep',
  web_fetch: 'WebFetch',
  read_url_content: 'WebFetch',
  view_content_chunk: 'WebFetch',
  google_web_search: 'WebSearch',
  web_search: 'WebSearch',
  search_web: 'WebSearch',
  write_todos: 'TodoWrite',
  todo_write: 'TodoWrite',
  save_memory: 'TodoWrite',
  update_focus: 'TodoWrite',
  update_steps: 'TodoWrite',
  task_boundary: 'TodoWrite',
  ask_permission: 'AskUserQuestion',
  ask_question: 'AskUserQuestion',
  notify_user: 'AskUserQuestion',
  invoke_subagent: 'Agent',
  send_message: 'Agent',
  define_subagent: 'Agent',
  manage_subagents: 'Agent',
  run_workflow: 'Agent',
  schedule: 'Agent',
  manage_task: 'Agent',
  browser_subagent: 'WebFetch',
});

export const AGY_TOOL_MAP = GEMINI_TOOL_MAP;

const GEMINI_DISTINCTIVE_TOOLS = new Set([
  'run_shell_command',
  'search_file_content',
  'google_web_search',
  'list_directory',
  'read_many_files',
  'write_todos',
  'save_memory',
]);

const AGY_DISTINCTIVE_TOOLS = new Set([
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
  'view_file',
  'view_file_outline',
  'view_code_item',
  'find_by_name',
  'command_status',
  'send_command_input',
  'read_url_content',
  'ask_permission',
  'invoke_subagent',
  'update_focus',
  'update_steps',
]);

// USD per 1M tokens (Google Gemini Developer API standard rates, longest prefix wins).
const GEMINI_PRICES = [
  ['gemini-3.1-pro', { input: 2.0, output: 12.0, cacheRead: 0.5 }],
  ['gemini-3-pro', { input: 2.0, output: 12.0, cacheRead: 0.5 }],
  ['gemini-3-flash', { input: 0.5, output: 3.0, cacheRead: 0.125 }],
  ['gemini-2.5-pro', { input: 1.25, output: 10.0, cacheRead: 0.3125 }],
  ['gemini-2.5-flash-lite', { input: 0.1, output: 0.4, cacheRead: 0.025 }],
  ['gemini-2.5-flash', { input: 0.3, output: 2.5, cacheRead: 0.075 }],
  ['gemini-2.0-flash-lite', { input: 0.075, output: 0.3, cacheRead: 0.01875 }],
  ['gemini-2.0-flash', { input: 0.1, output: 0.4, cacheRead: 0.025 }],
].sort((a, b) => b[0].length - a[0].length);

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

function partsText(parts) {
  if (typeof parts === 'string') return parts;
  if (!Array.isArray(parts)) {
    if (parts && typeof parts === 'object' && typeof parts.text === 'string') return parts.text;
    return '';
  }
  return parts.map((part) => {
    if (typeof part === 'string') return part;
    if (part && typeof part === 'object' && typeof part.text === 'string' && !part.thought) return part.text;
    return '';
  }).filter(Boolean).join('\n');
}

function textContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => (typeof part === 'string' ? part
      : part?.type === 'text' || part?.type === 'input_text' || part?.type === 'output_text' ? (part.text ?? '')
      : typeof part?.text === 'string' && !part?.thought ? part.text
      : part?.type === 'image' || part?.type === 'image_url' ? '[image]'
      : '')).filter(Boolean).join('\n');
  }
  if (content && typeof content === 'object') {
    if (typeof content.output === 'string') return content.output;
    if (typeof content.error === 'string') return content.error;
    if (typeof content.content === 'string') return content.content;
    if (typeof content.result === 'string') return content.result;
    return JSON.stringify(content);
  }
  return '';
}

/** Extracts the Gemini model ID from a REST path like `/v1beta/models/gemini-2.5-pro:streamGenerateContent`. */
export function extractGeminiModelFromRoute(rawRoute) {
  const match = String(rawRoute ?? '').match(/\/models\/([^/:?]+)(?::|$|\?)/);
  return match ? decodeURIComponent(match[1]) : null;
}

/** Maps a Gemini CLI tool name to RayTrace's canonical tool name. */
export function normalizeGeminiToolName(name) {
  const raw = String(name ?? '').trim();
  if (!raw) return 'tool';
  const lower = raw.toLowerCase();
  return Object.hasOwn(GEMINI_TOOL_MAP, lower) ? GEMINI_TOOL_MAP[lower] : raw;
}

/**
 * Normalizes Gemini CLI tool arguments to RayTrace's canonical argument shape
 * (preserving original keys while ensuring `command`, `file_path`, `path`,
 * `pattern`, `url`, `query`, etc.).
 */
export function normalizeGeminiToolArgs(canonicalName, argsRaw) {
  const obj = parseArgsObject(argsRaw);
  if (!obj) {
    if (canonicalName === 'Bash' && typeof argsRaw === 'string') {
      const normalized = { command: argsRaw };
      return { argsObject: normalized, argumentsJson: JSON.stringify(normalized) };
    }
    const fallback = argsRaw == null ? {} : { value: argsRaw };
    return { argsObject: fallback, argumentsJson: JSON.stringify(fallback) };
  }

  const out = { ...obj };
  if (canonicalName === 'Bash') {
    const command = out.command ?? out.CommandLine ?? out.command_line ?? out.cmd ?? out.script;
    if (command !== undefined) out.command = command;
    if (out.path === undefined && (out.dir_path !== undefined || out.Cwd !== undefined || out.cwd !== undefined)) {
      out.path = out.dir_path ?? out.Cwd ?? out.cwd;
    }
  } else if (canonicalName === 'Read' || canonicalName === 'Write' || canonicalName === 'Edit') {
    const filePath = out.file_path ?? out.TargetFile ?? out.AbsolutePath ?? out.File ?? out.absolute_path ?? out.filePath ?? out.path
      ?? (Array.isArray(out.paths) ? out.paths.find((p) => typeof p === 'string' && p) : undefined);
    if (filePath !== undefined) out.file_path = filePath;
    if (canonicalName === 'Read' && out.offset === undefined) {
      if (Number.isFinite(out.start_line)) out.offset = out.start_line;
      else if (Number.isFinite(out.StartLine)) out.offset = out.StartLine;
    }
    if (canonicalName === 'Write' && out.content === undefined && out.CodeContent !== undefined) {
      out.content = out.CodeContent;
    }
    if (canonicalName === 'Edit') {
      if (out.old_string === undefined) out.old_string = out.oldString ?? out.TargetContent ?? out.ReplacementChunks?.[0]?.TargetContent;
      if (out.new_string === undefined) out.new_string = out.newString ?? out.ReplacementContent ?? out.ReplacementChunks?.[0]?.ReplacementContent;
      if (out.replace_all === undefined && (out.replaceAll !== undefined || out.AllowMultiple !== undefined)) {
        out.replace_all = out.replaceAll ?? out.AllowMultiple;
      }
    }
  } else if (canonicalName === 'Grep') {
    if (out.path === undefined && (out.dir_path !== undefined || out.SearchPath !== undefined || out.directory !== undefined)) {
      out.path = out.dir_path ?? out.SearchPath ?? out.directory;
    }
    if (out.glob === undefined && (out.include !== undefined || out.Includes !== undefined)) {
      out.glob = out.include ?? out.Includes;
    }
    if (out.pattern === undefined && (out.query !== undefined || out.Query !== undefined)) {
      out.pattern = out.query ?? out.Query;
    }
  } else if (canonicalName === 'Glob' || canonicalName === 'LS') {
    if (out.path === undefined && (out.dir_path !== undefined || out.DirectoryPath !== undefined || out.SearchDirectory !== undefined || out.directory !== undefined)) {
      out.path = out.dir_path ?? out.DirectoryPath ?? out.SearchDirectory ?? out.directory;
    }
    if (canonicalName === 'Glob' && out.pattern === undefined && out.Pattern !== undefined) {
      out.pattern = out.Pattern;
    }
  } else if (canonicalName === 'WebFetch') {
    if (out.url === undefined && out.Url !== undefined) out.url = out.Url;
    if (out.url === undefined && typeof out.prompt === 'string') {
      const urlMatch = out.prompt.match(/https?:\/\/\S+/i);
      if (urlMatch) out.url = urlMatch[0];
    }
  } else if (canonicalName === 'WebSearch') {
    if (out.query === undefined && (out.Query !== undefined || out.search_query !== undefined)) {
      out.query = out.Query ?? out.search_query;
    }
  }
  return { argsObject: out, argumentsJson: JSON.stringify(out) };
}

/** Normalizes any wire/session tool-call item into a canonical Responses `function_call`. */
export function normalizeGeminiToolCall(item, fallbackId = null) {
  const rawName = item?.name ?? item?.function?.name ?? item?.tool ?? 'tool';
  const name = normalizeGeminiToolName(rawName);
  const rawArgs = item?.args ?? item?.arguments ?? item?.input ?? item?.function?.arguments ?? {};
  const { argumentsJson } = normalizeGeminiToolArgs(name, rawArgs);
  const callId = item?.call_id ?? item?.id ?? fallbackId ?? stableId('gemini-call', name, argumentsJson);
  return {
    type: 'function_call',
    call_id: callId,
    name,
    arguments: argumentsJson,
    status: 'completed',
  };
}

function normalizeGeminiTools(tools) {
  if (!Array.isArray(tools)) return undefined;
  const out = [];
  for (const entry of tools) {
    if (!entry || typeof entry !== 'object') continue;
    if (Array.isArray(entry.functionDeclarations)) {
      for (const fn of entry.functionDeclarations) {
        if (!fn || typeof fn !== 'object') continue;
        out.push({
          type: 'function',
          name: normalizeGeminiToolName(fn.name),
          ...(fn.description ? { description: fn.description } : {}),
          ...(fn.parameters || fn.parametersJsonSchema ? { parameters: fn.parameters ?? fn.parametersJsonSchema } : {}),
        });
      }
      continue;
    }
    if (entry.type === 'function' && entry.function && typeof entry.function === 'object') {
      const normalizedName = normalizeGeminiToolName(entry.function.name);
      out.push({
        ...entry,
        name: normalizedName,
        function: { ...entry.function, name: normalizedName },
      });
      continue;
    }
    if (typeof entry.name === 'string') {
      out.push({ ...entry, name: normalizeGeminiToolName(entry.name) });
      continue;
    }
    const keys = Object.keys(entry);
    if (keys.length) out.push({ type: 'custom', name: keys[0] });
  }
  return out;
}

function payloadToolNames(payload) {
  const names = [];
  if (!payload || typeof payload !== 'object') return names;
  if (Array.isArray(payload.tools)) {
    for (const tool of payload.tools) {
      if (Array.isArray(tool?.functionDeclarations)) {
        for (const fn of tool.functionDeclarations) {
          if (fn?.name) names.push(String(fn.name).toLowerCase());
        }
      }
      const name = tool?.name ?? tool?.function?.name;
      if (name) names.push(String(name).toLowerCase());
    }
  }
  return names;
}

/** Detects whether an HTTP request / payload originates from Antigravity CLI (`agy`). */
export function isAgyRequest(req, payload = req?.payload, provider = null) {
  if (provider === 'agy') return true;
  const agentHeader = String(req?.headers?.['x-raytace-agent'] ?? '').toLowerCase();
  if (agentHeader === 'agy' || agentHeader === 'antigravity' || agentHeader === 'antigravity-cli') return true;
  const upstreamHeader = String(req?.headers?.['x-raytace-upstream'] ?? '').toLowerCase();
  if (upstreamHeader === 'agy') return true;
  const routePath = String(req?.url ?? '').split('?')[0];
  if (routePath.startsWith('/agy/')) return true;
  return payloadToolNames(payload).some((name) => AGY_DISTINCTIVE_TOOLS.has(name));
}

/** Detects whether an HTTP request / payload originates from Gemini CLI or targets Gemini API (including `agy`). */
export function isGeminiRequest(req, payload = req?.payload, provider = null) {
  if (provider === 'gemini' || provider === 'agy') return true;
  if (isAgyRequest(req, payload, provider)) return true;
  const agentHeader = String(req?.headers?.['x-raytace-agent'] ?? '').toLowerCase();
  if (agentHeader === 'gemini' || agentHeader === 'gemini-cli') return true;
  const upstreamHeader = String(req?.headers?.['x-raytace-upstream'] ?? '').toLowerCase();
  if (upstreamHeader === 'gemini') return true;
  const routePath = String(req?.url ?? '').split('?')[0];
  if (routePath.startsWith('/v1beta/') || routePath.startsWith('/gemini/') || routePath.startsWith('/agy/')
    || /\/models\/[^/]+:(?:streamG|g)enerateContent$/.test(routePath)) return true;
  if (payload && typeof payload === 'object') {
    if (Array.isArray(payload.contents)) return true;
    if (Array.isArray(payload.tools) && payload.tools.some((t) => Array.isArray(t?.functionDeclarations))) return true;
    if (payloadToolNames(payload).some((name) => GEMINI_DISTINCTIVE_TOOLS.has(name))) return true;
  }
  return false;
}

export function isAgyExchange(row) {
  if (!row || typeof row !== 'object') return false;
  if (row.agent_name === 'agy' || row.provider === 'agy' || row.source?.kind === 'agy') return true;
  return isAgyRequest({ url: row.route, headers: row.request?.headers }, row.request?.payload, row.provider);
}

export function isGeminiExchange(row) {
  if (!row || typeof row !== 'object') return false;
  if (isAgyExchange(row)) return true;
  if (row.agent_name === 'gemini' || row.provider === 'gemini' || row.source?.kind === 'gemini') return true;
  return isGeminiRequest({ url: row.route, headers: row.request?.headers }, row.request?.payload, row.provider);
}

// --- Cost & Usage normalization ----------------------------------------------

export function estimateGeminiCost(model, usage) {
  if (!model || !usage) return null;
  const bare = String(model).replace(/^models\//, '').replace(/^google\//, '').toLowerCase();
  const price = GEMINI_PRICES.find(([prefix]) => bare.startsWith(prefix))?.[1];
  if (!price) return null;
  const inputTotal = num(usage.input_tokens) ?? 0;
  const cacheRead = Math.min(inputTotal, num(usage.cache_read_input_tokens) ?? 0);
  const uncachedInput = Math.max(0, inputTotal - cacheRead);
  const outputTotal = num(usage.output_tokens) ?? 0;
  const dollars = uncachedInput * price.input + cacheRead * price.cacheRead + outputTotal * price.output;
  return Number((dollars / 1_000_000).toFixed(8));
}

export function normalizeGeminiUsage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  // Native Gemini usageMetadata
  if ('promptTokenCount' in raw || 'candidatesTokenCount' in raw || 'totalTokenCount' in raw) {
    const inputTokens = num(raw.promptTokenCount);
    const candidatesTokens = num(raw.candidatesTokenCount);
    const thoughtsTokens = num(raw.thoughtsTokenCount);
    const outputTokens = candidatesTokens !== null || thoughtsTokens !== null
      ? (candidatesTokens ?? 0) + (thoughtsTokens ?? 0)
      : num(raw.totalTokenCount) !== null && inputTokens !== null
        ? Math.max(0, raw.totalTokenCount - inputTokens)
        : null;
    const cacheRead = num(raw.cachedContentTokenCount);
    return {
      ...raw,
      ...(inputTokens !== null ? { input_tokens: inputTokens } : {}),
      ...(outputTokens !== null ? { output_tokens: outputTokens } : {}),
      ...(cacheRead !== null ? { cache_read_input_tokens: cacheRead } : {}),
      ...(thoughtsTokens !== null ? { thoughts_tokens: thoughtsTokens } : {}),
    };
  }
  const inputTokens = num(raw.input_tokens ?? raw.prompt_tokens);
  const outputTokens = num(raw.output_tokens ?? raw.completion_tokens);
  const cost = num(raw.cost);
  const cacheRead = num(raw.cache_read_input_tokens ?? raw.prompt_tokens_details?.cached_tokens ?? raw.input_tokens_details?.cached_tokens);
  return {
    ...raw,
    ...(inputTokens !== null ? { input_tokens: inputTokens } : {}),
    ...(outputTokens !== null ? { output_tokens: outputTokens } : {}),
    ...(cost !== null ? { cost } : {}),
    ...(cacheRead !== null ? { cache_read_input_tokens: cacheRead } : {}),
  };
}

// --- Request normalization ---------------------------------------------------

function functionResponseOutput(fr) {
  const response = fr?.response;
  let output = '';
  let isError = Boolean(fr?.isError ?? fr?.is_error);
  if (typeof response === 'string') {
    output = response;
  } else if (response && typeof response === 'object') {
    if (response.error !== undefined && response.error !== null) {
      isError = true;
      output = typeof response.error === 'string' ? response.error : JSON.stringify(response.error);
    } else if (response.output !== undefined) {
      output = typeof response.output === 'string' ? response.output : JSON.stringify(response.output);
    } else if (response.content !== undefined) {
      output = typeof response.content === 'string' ? response.content : JSON.stringify(response.content);
    } else if (response.result !== undefined) {
      output = typeof response.result === 'string' ? response.result : JSON.stringify(response.result);
    } else {
      output = JSON.stringify(response);
    }
  }
  return { output, isError };
}

function geminiContentsToInput(contents) {
  const input = [];
  const pendingIdsByName = new Map();
  let callCounter = 0;

  for (const entry of contents) {
    if (!entry || typeof entry !== 'object') continue;
    const role = entry.role === 'model' || entry.role === 'assistant' ? 'assistant' : 'user';
    const parts = Array.isArray(entry.parts) ? entry.parts : [];

    if (role === 'assistant') {
      const textBuf = [];
      for (const part of parts) {
        if (!part || typeof part !== 'object') continue;
        if (typeof part.text === 'string' && part.text && !part.thought) {
          textBuf.push(part.text);
          continue;
        }
        const fc = part.functionCall ?? part.function_call;
        if (fc && typeof fc === 'object') {
          if (textBuf.length) {
            input.push({ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: textBuf.join('\n') }] });
            textBuf.length = 0;
          }
          const call = normalizeGeminiToolCall(fc, `gemini_call_${++callCounter}`);
          const rawName = String(fc.name ?? '').toLowerCase();
          if (rawName) {
            const queue = pendingIdsByName.get(rawName) ?? [];
            queue.push(call.call_id);
            pendingIdsByName.set(rawName, queue);
          }
          input.push(call);
        }
      }
      if (textBuf.length) {
        input.push({ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: textBuf.join('\n') }] });
      }
      continue;
    }

    const userText = [];
    for (const part of parts) {
      if (!part || typeof part !== 'object') continue;
      if (typeof part.text === 'string' && part.text) {
        userText.push(part.text);
        continue;
      }
      const fr = part.functionResponse ?? part.function_response;
      if (fr && typeof fr === 'object') {
        if (userText.length) {
          input.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text: userText.join('\n') }] });
          userText.length = 0;
        }
        const rawName = String(fr.name ?? '').toLowerCase();
        const queue = rawName ? pendingIdsByName.get(rawName) : null;
        const callId = fr.id ?? fr.call_id ?? (queue?.length ? queue.shift() : null) ?? `gemini_call_${++callCounter}`;
        const { output, isError } = functionResponseOutput(fr);
        input.push({
          type: 'function_call_output',
          call_id: callId,
          name: normalizeGeminiToolName(fr.name),
          output,
          ...(isError ? { is_error: true } : {}),
        });
      }
    }
    if (userText.length) {
      input.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text: userText.join('\n') }] });
    }
  }
  return input;
}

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
    if (text) items.push({ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text }] });
    if (Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls) items.push(normalizeGeminiToolCall(tc));
    }
    return items;
  }
  if (msg.role === 'user') {
    const text = textContent(msg.content).trim();
    return text ? [{ type: 'message', role: 'user', content: [{ type: 'input_text', text }] }] : [];
  }
  return [];
}

function normalizeRequestPayload(payload, rawRoute = null) {
  if (!payload || typeof payload !== 'object') return payload;
  const tools = normalizeGeminiTools(payload.tools);
  const routeModel = extractGeminiModelFromRoute(rawRoute);
  const model = payload.model ?? routeModel ?? undefined;

  if (Array.isArray(payload.contents)) {
    const sysRaw = payload.systemInstruction ?? payload.system_instruction;
    const sysText = sysRaw ? partsText(sysRaw.parts ?? sysRaw).trim() : '';
    const input = geminiContentsToInput(payload.contents);
    const { contents: _contents, systemInstruction: _si, system_instruction: _si2, tools: _tools, ...rest } = payload;
    return {
      ...rest,
      ...(model ? { model } : {}),
      ...(sysText ? { instructions: sysText } : {}),
      ...(tools ? { tools } : {}),
      input,
    };
  }

  if (Array.isArray(payload.input)) {
    const input = payload.input.map((item) => {
      if (item && /function_call|tool_use|tool_call/i.test(item.type || '') && item.type !== 'function_call_output') {
        return normalizeGeminiToolCall(item);
      }
      return item;
    });
    return { ...payload, ...(model ? { model } : {}), ...(tools ? { tools } : {}), input };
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
      input.push(...chatMessageToInputItems(msg));
    }
    const instructions = payload.instructions ?? (systemBlocks.length ? systemBlocks.join('\n\n') : undefined);
    const { messages: _messages, system: _system, ...rest } = payload;
    return {
      ...rest,
      ...(model ? { model } : {}),
      ...(instructions ? { instructions } : {}),
      ...(tools ? { tools } : {}),
      input,
    };
  }

  return {
    ...payload,
    ...(model ? { model } : {}),
    ...(tools ? { tools } : {}),
  };
}

// --- Response normalization --------------------------------------------------

function foldGeminiChunks(chunks, fallbackModel = null) {
  let id = null;
  let model = fallbackModel;
  let finishReason = null;
  let usage = null;
  let text = '';
  let thoughts = '';
  const toolCalls = [];
  const seenIds = new Set();

  for (const chunk of chunks) {
    if (!chunk || typeof chunk !== 'object') continue;
    if (chunk.responseId) id = chunk.responseId;
    if (chunk.modelVersion) model = chunk.modelVersion;
    if (chunk.usageMetadata) usage = chunk.usageMetadata;
    const candidate = Array.isArray(chunk.candidates) ? chunk.candidates[0] : null;
    if (!candidate) continue;
    if (candidate.finishReason) finishReason = candidate.finishReason;
    const parts = Array.isArray(candidate.content?.parts) ? candidate.content.parts : [];
    for (const part of parts) {
      if (!part || typeof part !== 'object') continue;
      if (typeof part.text === 'string') {
        if (part.thought) thoughts += part.text;
        else text += part.text;
      }
      const fc = part.functionCall ?? part.function_call;
      if (fc && typeof fc === 'object') {
        if (fc.id && seenIds.has(fc.id)) continue;
        if (fc.id) seenIds.add(fc.id);
        toolCalls.push(normalizeGeminiToolCall(fc, `gemini_call_${toolCalls.length + 1}`));
      }
    }
  }

  const output = [];
  if (thoughts) output.push({ type: 'reasoning', summary: [{ type: 'summary_text', text: thoughts }] });
  if (text) output.push({ type: 'message', role: 'assistant', id: `${id || 'gemini'}-0`, status: 'completed', content: [{ type: 'output_text', text }] });
  output.push(...toolCalls);

  return {
    id,
    model,
    status: 'completed',
    stop_reason: finishReason,
    output,
    usage: normalizeGeminiUsage(usage),
  };
}

function foldChatCompletionEvents(events, fallbackModel = null) {
  let id = null;
  let model = fallbackModel;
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
    output.push(normalizeGeminiToolCall({ id: tc.id, name: tc.name, arguments: tc.arguments }, `call_${idx}`));
  }
  return {
    id,
    model,
    status: 'completed',
    stop_reason: finishReason,
    output,
    usage: normalizeGeminiUsage(usage),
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
    try { events.push(JSON.parse(body)); } catch { /* ignore invalid frame */ }
  }
  return events.length ? { stream: true, events } : null;
}

function normalizeResponsePayload(payload, fallbackModel = null) {
  if (typeof payload === 'string') {
    const trimmed = payload.trim();
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
      try { payload = JSON.parse(trimmed); } catch { /* try SSE */ }
    }
    if (typeof payload === 'string') {
      const sse = parseSseText(payload);
      if (sse) payload = sse;
      else return payload;
    }
  }
  if (Array.isArray(payload)) {
    return foldGeminiChunks(payload, fallbackModel);
  }
  if (!payload || typeof payload !== 'object') return payload;

  if (Array.isArray(payload.output)) {
    const output = payload.output.map((item) => {
      if (item && /function_call|tool_use|tool_call/i.test(item.type || '')) return normalizeGeminiToolCall(item);
      return item;
    });
    return {
      ...payload,
      model: payload.model ?? fallbackModel,
      status: payload.status ?? 'completed',
      output,
      ...(payload.usage ? { usage: normalizeGeminiUsage(payload.usage) } : {}),
    };
  }

  if (payload.stream && Array.isArray(payload.events)) {
    const isGeminiStream = payload.events.some((e) => Array.isArray(e?.candidates) || e?.usageMetadata);
    if (isGeminiStream) return foldGeminiChunks(payload.events, fallbackModel);
    return foldChatCompletionEvents(payload.events, fallbackModel);
  }

  if (Array.isArray(payload.candidates) || payload.usageMetadata) {
    return foldGeminiChunks([payload], fallbackModel);
  }

  if (Array.isArray(payload.choices)) {
    const choice = payload.choices[0] ?? {};
    const msg = choice.message ?? {};
    const output = [];
    const text = textContent(msg.content);
    if (text) output.push({ type: 'message', role: 'assistant', id: `${payload.id || 'chat'}-0`, status: 'completed', content: [{ type: 'output_text', text }] });
    if (Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls) output.push(normalizeGeminiToolCall(tc));
    }
    return {
      id: payload.id ?? null,
      model: payload.model ?? fallbackModel,
      status: 'completed',
      stop_reason: choice.finish_reason ?? null,
      output,
      usage: normalizeGeminiUsage(payload.usage),
    };
  }

  return payload;
}

/**
 * Normalizes a captured proxy `model.exchange` row from Gemini CLI (Gemini
 * REST/SSE or OpenAI-compatible wire formats) into RayTrace's canonical
 * `model.exchange` shape with normalized tool calls, usage/cost, and `agent_name: 'gemini'`.
 */
export function normalizeGeminiExchange(exchange, { rawRoute = null, agentName = null } = {}) {
  if (!exchange || typeof exchange !== 'object') return exchange;
  const routeForModel = rawRoute ?? exchange.route ?? null;
  const resolvedAgent = agentName
    ?? (exchange.agent_name === 'agy' || isAgyExchange(exchange) ? 'agy' : exchange.agent_name || 'gemini');
  const reqPayload = normalizeRequestPayload(exchange.request?.payload ?? null, routeForModel);
  const resPayload = normalizeResponsePayload(exchange.response?.payload ?? null, reqPayload?.model ?? null);
  const model = resPayload?.model ?? reqPayload?.model ?? null;
  if (reqPayload && !reqPayload.model && model) reqPayload.model = model;

  const usage = resPayload?.usage ?? null;
  const elapsed = exchange.completed_at && exchange.timestamp
    ? Date.parse(exchange.completed_at) - Date.parse(exchange.timestamp)
    : NaN;
  const durationMs = Number.isFinite(elapsed) && elapsed >= 0 ? elapsed : null;
  const directCost = num(usage?.cost);
  const estimatedCost = directCost === null && exchange.provider !== 'openrouter'
    ? estimateGeminiCost(model, usage)
    : null;
  const cost = directCost ?? estimatedCost;
  const metrics = usage || exchange.metrics ? {
    input: num(usage?.input_tokens) ?? exchange.metrics?.input ?? null,
    output: num(usage?.output_tokens) ?? exchange.metrics?.output ?? null,
    cost: cost ?? exchange.metrics?.cost ?? null,
    ...(estimatedCost !== null && directCost === null ? { costEstimated: true } : {}),
    durationMs: durationMs ?? exchange.metrics?.durationMs ?? null,
  } : exchange.metrics;

  return {
    ...exchange,
    agent_name: resolvedAgent,
    metrics,
    request: exchange.request ? { ...exchange.request, payload: reqPayload } : exchange.request,
    response: exchange.response ? { ...exchange.response, payload: resPayload } : exchange.response,
  };
}

// --- Session fixture adapter -------------------------------------------------

function toIso(value, fallbackMs) {
  if (typeof value === 'string' && Number.isFinite(Date.parse(value))) return new Date(value).toISOString();
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString();
  return new Date(fallbackMs).toISOString();
}

/**
 * Converts a recorded Gemini CLI session fixture (either an array of raw
 * wire exchanges or a Gemini CLI chat `{ sessionId, messages }` export) into
 * canonical RayTrace `model.exchange` rows and a `toolResults` map.
 */
export function exchangesFromGeminiSession(session, {
  sessionId: filedUnder = null,
  sessionStartedAt = null,
  agentName = 'gemini',
  provider = 'gemini',
} = {}) {
  if (Array.isArray(session)) {
    const isStreamJson = session.some((row) => row && typeof row.event === 'string');
    if (isStreamJson) {
      return exchangesFromAgyStreamEvents(session, { sessionId: filedUnder, sessionStartedAt, agentName, provider });
    }
    const exchanges = session.map((row) => {
      const resolvedAgent = row?.agent_name ?? (isAgyExchange(row) ? 'agy' : agentName);
      const resolvedProvider = row?.provider ?? (resolvedAgent === 'agy' ? 'agy' : provider);
      const normalized = normalizeGeminiExchange({ ...row, provider: resolvedProvider }, { agentName: resolvedAgent });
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
  const rawSessionId = session?.sessionId ?? `${agentName}-session`;
  const sessionId = filedUnder ?? rawSessionId;
  const firstMs = Number.isFinite(Date.parse(session?.startTime ?? ''))
    ? Date.parse(session.startTime)
    : Number.isFinite(Date.parse(messages[0]?.timestamp ?? ''))
      ? Date.parse(messages[0].timestamp)
      : Date.now();
  const startedAt = sessionStartedAt ?? toIso(firstMs, firstMs);

  const exchanges = [];
  const toolResults = new Map();
  const conversation = [];
  let lastMs = firstMs;

  for (const msg of messages) {
    const msgMs = Number.isFinite(Date.parse(msg?.timestamp ?? '')) ? Date.parse(msg.timestamp) : lastMs + 250;
    const type = msg?.type ?? msg?.role;
    if (type === 'user') {
      const text = textContent(msg.content).trim();
      if (text) conversation.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
      lastMs = msgMs;
      continue;
    }
    if (type !== 'gemini' && type !== 'model' && type !== 'assistant' && type !== 'agy') continue;

    const msgId = msg.id ?? stableId(`${agentName}-msg`, rawSessionId, String(exchanges.length));
    const model = msg.model ?? session?.model ?? 'gemini-2.5-pro';
    const output = [];
    const results = [];

    for (const thought of msg.thoughts ?? []) {
      const summaryText = [thought?.subject, thought?.description].filter(Boolean).join(': ');
      if (summaryText) output.push({ type: 'reasoning', summary: [{ type: 'summary_text', text: summaryText }] });
    }
    const text = textContent(msg.content).trim();
    if (text) {
      output.push({ type: 'message', role: 'assistant', id: `${msgId}-0`, status: 'completed', content: [{ type: 'output_text', text }] });
    }
    for (const [idx, tc] of (msg.toolCalls ?? []).entries()) {
      const call = normalizeGeminiToolCall({
        id: tc.id ?? `${msgId}-tool-${idx}`,
        name: tc.name,
        args: tc.args ?? tc.arguments ?? {},
      });
      output.push(call);
      if (tc.result !== undefined || tc.status === 'error' || tc.status === 'success') {
        const isError = tc.status === 'error';
        const resultText = typeof tc.result === 'string'
          ? tc.result
          : Array.isArray(tc.result)
            ? tc.result.map((r) => r?.functionResponse?.response?.output ?? r?.text ?? JSON.stringify(r)).join('\n')
            : JSON.stringify(tc.result ?? '');
        const item = {
          type: 'function_call_output',
          call_id: call.call_id,
          name: call.name,
          output: resultText,
          ...(isError ? { is_error: true } : {}),
        };
        results.push(item);
        toolResults.set(call.call_id, item);
      }
    }

    const tokens = msg.tokens ?? null;
    const usage = tokens ? normalizeGeminiUsage({
      input_tokens: num(tokens.input) ?? 0,
      output_tokens: (num(tokens.output) ?? 0) + (num(tokens.thoughts) ?? 0),
      ...(num(tokens.cached) !== null ? { cache_read_input_tokens: num(tokens.cached) } : {}),
    }) : null;
    const cost = estimateGeminiCost(model, usage);

    exchanges.push({
      event_type: 'model.exchange',
      session_id: sessionId,
      session_started_at: startedAt,
      agent_session_id: rawSessionId,
      agent_name: agentName,
      trace_id: stableId(`${agentName}-trace`, rawSessionId, msgId),
      span_id: stableId(`${agentName}-span`, rawSessionId, msgId),
      parent_span_id: null,
      timestamp: toIso(lastMs, lastMs),
      completed_at: toIso(msgMs, msgMs),
      provider,
      route: `/v1beta/models/${model}:streamGenerateContent`,
      method: 'POST',
      metrics: {
        input: usage?.input_tokens ?? null,
        output: usage?.output_tokens ?? null,
        cost,
        ...(cost !== null ? { costEstimated: true } : {}),
        durationMs: Math.max(0, msgMs - lastMs),
      },
      source: { kind: agentName, message_id: msgId },
      request: {
        headers: null,
        bytes: null,
        sha256: null,
        payload: { model, input: structuredClone(conversation) },
      },
      response: {
        status: 200,
        headers: null,
        bytes: null,
        sha256: null,
        payload: { id: msgId, model, status: 'completed', stop_reason: 'STOP', output, usage },
      },
    });

    conversation.push(...output.filter((item) => item.type !== 'reasoning'));
    conversation.push(...results);
    lastMs = msgMs;
  }

  return { exchanges, toolResults };
}

function exchangesFromAgyStreamEvents(events, {
  sessionId: filedUnder = null,
  sessionStartedAt = null,
  agentName = 'agy',
  provider = 'agy',
} = {}) {
  const initEvent = events.find((e) => e?.event === 'init');
  const rawSessionId = initEvent?.conversation_id || events.find((e) => e?.step_update?.conversation_id)?.step_update?.conversation_id || 'agy-session';
  const sessionId = filedUnder ?? rawSessionId;
  const model = initEvent?.init?.model || 'gemini-2.5-pro';
  const baseMs = Number.isFinite(Date.parse(sessionStartedAt ?? '')) ? Date.parse(sessionStartedAt) : Date.now() - 10_000;
  const startedAt = sessionStartedAt ?? toIso(baseMs, baseMs);
  const exchanges = [];
  const toolResults = new Map();
  const conversation = [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Antigravity CLI session' }] }];

  const toolSteps = [];
  let answerText = '';
  let lastUsage = null;
  let totalDurationSec = 0;

  for (const ev of events) {
    if (ev?.event === 'step_update' && ev.step_update) {
      const su = ev.step_update;
      if (su.state !== 'DONE') continue;
      if (su.step_type === 'tool' && su.tool_info) toolSteps.push(su);
      else if (su.step_type === 'agent_response' && typeof su.text_delta === 'string') {
        answerText += su.text_delta;
        if (su.usage) lastUsage = su.usage;
        if (Number.isFinite(su.duration_seconds)) totalDurationSec += su.duration_seconds;
      }
    } else if (ev?.event === 'result' && ev.result) {
      if (!answerText && typeof ev.result.response === 'string') answerText = ev.result.response;
      if (!lastUsage && ev.result.usage) lastUsage = ev.result.usage;
      if (!totalDurationSec && Number.isFinite(ev.result.duration_seconds)) totalDurationSec = ev.result.duration_seconds;
    }
  }

  const output = [];
  for (const [idx, step] of toolSteps.entries()) {
    const info = step.tool_info;
    const call = normalizeGeminiToolCall({
      id: `${rawSessionId}-step-${step.step_index ?? idx}`,
      name: info.name ?? step.tool_name,
      args: info.parameters ?? {},
    });
    output.push(call);
    const isError = Boolean(info.error);
    const outText = isError ? (info.error.message || JSON.stringify(info.error)) : (typeof info.output === 'string' ? info.output : JSON.stringify(info.output ?? ''));
    toolResults.set(call.call_id, {
      type: 'function_call_output',
      call_id: call.call_id,
      name: call.name,
      output: outText,
      ...(isError ? { is_error: true } : {}),
    });
  }
  if (answerText.trim()) {
    output.push({ type: 'message', role: 'assistant', id: `${rawSessionId}-resp`, status: 'completed', content: [{ type: 'output_text', text: answerText.trim() }] });
  }
  const usage = lastUsage ? normalizeGeminiUsage({
    input_tokens: num(lastUsage.input_tokens) ?? 0,
    output_tokens: num(lastUsage.output_tokens) ?? 0,
    ...(num(lastUsage.cache_read_tokens) !== null ? { cache_read_input_tokens: num(lastUsage.cache_read_tokens) } : {}),
  }) : null;
  const cost = estimateGeminiCost(model, usage);
  const completedMs = baseMs + Math.round((totalDurationSec || 1) * 1000);
  exchanges.push({
    event_type: 'model.exchange',
    session_id: sessionId,
    session_started_at: startedAt,
    agent_session_id: rawSessionId,
    agent_name: agentName,
    trace_id: stableId(`${agentName}-trace`, rawSessionId, '0'),
    span_id: stableId(`${agentName}-span`, rawSessionId, '0'),
    parent_span_id: null,
    timestamp: toIso(baseMs, baseMs),
    completed_at: toIso(completedMs, completedMs),
    provider,
    route: `/v1beta/models/${model}:streamGenerateContent`,
    method: 'POST',
    metrics: {
      input: usage?.input_tokens ?? null,
      output: usage?.output_tokens ?? null,
      cost,
      ...(cost !== null ? { costEstimated: true } : {}),
      durationMs: Math.max(0, completedMs - baseMs),
    },
    source: { kind: agentName, stream_json: true },
    request: { headers: null, bytes: null, sha256: null, payload: { model, input: conversation } },
    response: { status: 200, headers: null, bytes: null, sha256: null, payload: { id: `${rawSessionId}-0`, model, status: 'completed', stop_reason: 'STOP', output, usage } },
  });
  return { exchanges, toolResults };
}

/** Converts a recorded Antigravity CLI (`agy`) session fixture into canonical `model.exchange` rows (`provider: 'agy'`, `agent_name: 'agy'`). */
export function exchangesFromAgySession(session, options = {}) {
  return exchangesFromGeminiSession(session, { agentName: 'agy', provider: 'agy', ...options });
}
