// Item types that carry a tool's result back to the model, across providers.
export const TOOL_RESULT_KINDS = ['function_call_output', 'custom_tool_call_output', 'tool_result'];

const outputText = (output) => typeof output === 'string' ? output : Array.isArray(output) ? output.map(part => part?.text || '').join('\n') : '';

// Unified exec returns this object directly or serializes it as the tool output.
// Only read the outer envelope; its output field is command-owned text.
function executionResult(output) {
  let result = output;
  if (typeof output === 'string') {
    try { result = JSON.parse(output); } catch { return null; }
  }
  return result && typeof result === 'object' && !Array.isArray(result)
    && typeof result.output === 'string'
    && (Number.isInteger(result.exit_code) || Number.isInteger(result.session_id)) ? result : null;
}

/** What the runner itself reported about a finished command: exit code and
 * wall time, from its header only (never from command output). Either field
 * is null when the runner did not state it -- including a command still
 * running, whose wall time is how long Codex waited, not how long it ran. */
export function toolResultFacts(item) {
  const facts = { exitCode: null, wallMs: null };
  const output = item?.output ?? item?.content;
  const execution = executionResult(output);
  if (execution) {
    if (Number.isInteger(execution.exit_code)) {
      facts.exitCode = execution.exit_code;
      if (Number.isFinite(execution.wall_time_seconds) && execution.wall_time_seconds >= 0) {
        facts.wallMs = Math.round(execution.wall_time_seconds * 1000);
      }
    }
    return facts;
  }
  const text = outputText(output);
  if (/^(?:Chunk ID: [\w-]+\r?\n)?Wall time:/i.test(text)) {
    const header = text.split(/^Output:\s*$/m)[0].slice(0, 1000);
    const exit = header.match(/^Process exited with code (-?\d+)\s*$/m);
    if (!exit) return facts;
    facts.exitCode = Number(exit[1]);
    const wall = header.match(/^Wall time: ([\d.]+) seconds?\s*$/m);
    if (wall) facts.wallMs = Math.round(Number(wall[1]) * 1000);
    return facts;
  }
  // The older shell tool: a JSON string with runner metadata alongside output.
  let parsed = output && typeof output === 'object' && !Array.isArray(output) ? output : null;
  if (!parsed && typeof output === 'string' && output.startsWith('{')) { try { parsed = JSON.parse(output); } catch { parsed = null; } }
  const metadata = parsed?.metadata;
  if (metadata && typeof metadata.exit_code === 'number') {
    facts.exitCode = metadata.exit_code;
    if (typeof metadata.duration_seconds === 'number') facts.wallMs = Math.round(metadata.duration_seconds * 1000);
    return facts;
  }
  // Claude Code's Bash tool: a failed command's result is an error that
  // begins "Exit code N"; a command that worked says nothing about its code.
  // Only an error is read for the code: the same words can be a command's own output.
  if (typeof output === 'string' || Array.isArray(output)) {
    const exit = item?.is_error === true ? text.match(/^Exit code (-?\d+)\s*(?:\n|$)/) : null;
    if (exit) facts.exitCode = Number(exit[1]);
    else if (item?.is_error !== true) facts.impliedSuccess = true;
  }
  return facts;
}

// Remove only the runner's header, not identifiers inside actual command output.
export function toolResultStatus(item) {
  const output = item.output ?? item.content;
  if (item.is_error === true || item.status === 'failed') return 'Failed';
  const execution = executionResult(output);
  const code = item.exit_code ?? execution?.exit_code ?? (output && typeof output === 'object' && !Array.isArray(output) ? output.exit_code : undefined);
  if (typeof code === 'number') return code === 0 ? 'Successful' : 'Failed';
  if (execution && Number.isInteger(execution.session_id)) return 'Still running';
  const text = outputText(output);
  // Read runner metadata only, never infer failure from file contents or logs.
  const header = text.split(/^Output:\s*$/m)[0].slice(0, 1000);
  if (/^(?:Chunk ID: [\w-]+\r?\n)?Wall time:/i.test(text)) {
    const exit = header.match(/^Process exited with code (-?\d+)\s*$/m);
    if (exit) return Number(exit[1]) === 0 ? 'Successful' : 'Failed';
    if (/^Process running with session ID /m.test(header)) return 'Still running';
  }
  if (/^Script failed\b/.test(text)) return 'Failed';
  if (/^Script completed\b/.test(text)) return 'Successful';
  if (item.status === 'omitted' || item.omitted === true) return 'Output omitted';
  if (item.status === 'cancelled') return 'Cancelled';
  if (item.status === 'in_progress') return 'Still running';
  if (output == null || output === '') return 'No output';
  return 'Result received';
}

export function stripChunkHeader(text) {
  return typeof text === 'string'
    ? text.replace(/^Chunk ID: [a-zA-Z0-9_-]+\r?\n(?=Wall time:)/, '')
    : text;
}

export function omitToolChunkIds(value) {
  if (Array.isArray(value)) return value.map(omitToolChunkIds);
  if (!value || typeof value !== 'object') return value;
  const toolOutput = TOOL_RESULT_KINDS.includes(value.type);
  const evidence = value.kind === 'tool result';
  return Object.fromEntries(Object.entries(value).filter(([key]) => !(toolOutput && key === 'chunk_id')).map(([key, item]) => {
    if ((toolOutput && ['output', 'content'].includes(key)) || (evidence && ['content', 'preview'].includes(key))) {
      if (Array.isArray(item)) return [key, item.map(part => part && typeof part === 'object' ? { ...part, ...(typeof part.text === 'string' ? { text: stripChunkHeader(part.text) } : {}) } : part)];
      return [key, stripChunkHeader(item)];
    }
    return [key, omitToolChunkIds(item)];
  }));
}

// --- native tools ------------------------------------------------------------------

// Tools that work on files inside the agent: no program starts, so a sandbox
// has no process to see for them. Claude Code's, Codex's apply_patch, and Gemini CLI's.
const FILE_TOOLS = {
  Read: 'read', NotebookRead: 'read', Write: 'wrote', Edit: 'wrote', MultiEdit: 'wrote', NotebookEdit: 'wrote',
  apply_patch: 'wrote', Glob: 'listed', LS: 'listed', Grep: 'listed',
  // Gemini CLI & Antigravity CLI (agy) native names
  read_file: 'read', read_many_files: 'read', view_file: 'read', view_file_outline: 'read', view_code_item: 'read',
  write_file: 'wrote', write_to_file: 'wrote', edit_file: 'wrote', replace: 'wrote', replace_file_content: 'wrote', multi_replace_file_content: 'wrote',
  glob: 'listed', find_by_name: 'listed', list_directory: 'listed', list_dir: 'listed', ls: 'listed',
  grep: 'listed', search_file_content: 'listed', grep_search: 'listed',
};
// Others that run inside the agent too; so does every MCP tool (mcp__server__tool).
const AGENT_TOOLS = new Set([
  'TodoWrite', 'TodoRead', 'WebFetch', 'WebSearch', 'Task', 'Agent', 'Skill', 'ToolSearch', 'AskUserQuestion', 'ExitPlanMode', 'EnterPlanMode', 'BashOutput',
  'update_plan', 'view_image', 'web_search',
  'web_fetch', 'google_web_search', 'write_todos', 'todo_write', 'save_memory',
  'read_url_content', 'view_content_chunk', 'search_web', 'ask_permission', 'ask_question',
  'update_focus', 'update_steps', 'task_boundary', 'notify_user', 'invoke_subagent', 'send_message',
  'define_subagent', 'manage_subagents', 'run_workflow', 'schedule', 'manage_task',
  'command_status', 'send_command_input', 'read_terminal', 'browser_subagent',
]);

function toolArgs(argsRaw) {
  if (argsRaw && typeof argsRaw === 'object' && !Array.isArray(argsRaw)) return argsRaw;
  try { const parsed = JSON.parse(String(argsRaw ?? '')); return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null; } catch { return null; }
}

/** How a tool call runs: 'file' (a native file tool) and 'agent' start no
 * program; anything else is a 'command' the sandbox can be expected to see. */
export function callKind(name) {
  return Object.hasOwn(FILE_TOOLS, name) ? 'file' : AGENT_TOOLS.has(name) || String(name ?? '').startsWith('mcp__') ? 'agent' : 'command';
}

/** The file a native file tool worked on, stated by its arguments rather than
 * read out of a command line; null for any other tool. */
export function nativeFileOperation(name, argsRaw) {
  if (!Object.hasOwn(FILE_TOOLS, name)) return null;
  const args = toolArgs(argsRaw) ?? {};
  const path = [
    args.file_path, args.absolute_path, args.AbsolutePath, args.TargetFile, args.File, args.filePath,
    args.dir_path, args.DirectoryPath, args.SearchPath, args.SearchDirectory, args.directory, args.notebook_path, args.path,
    ...(Array.isArray(args.paths) ? args.paths : []),
  ].find((value) => typeof value === 'string' && value);
  const isGrep = /^(?:Grep|grep|search_file_content|grep_search)$/.test(name);
  const isGlob = /^(?:Glob|glob|find_by_name)$/.test(name);
  const isRead = /^(?:Read|read|read_file|read_many_files|view_file|view_file_outline|view_code_item)$/.test(name);
  // A search that prints matching lines puts file contents in context.
  const op = isGrep && args.output_mode === 'content' ? 'read' : FILE_TOOLS[name];
  const pattern = [args.pattern, args.Pattern, args.query, args.Query].find((v) => typeof v === 'string');
  if (!path && !pattern) return null;
  const offset = Number.isFinite(args.offset) ? args.offset
    : Number.isFinite(args.start_line) ? args.start_line
    : Number.isFinite(args.StartLine) ? args.StartLine : null;
  const range = isRead && offset !== null ? `, from line ${offset}` : '';
  return { op, path: path ?? '.',
    text: isGrep ? `"${pattern ?? ''}" in ${path ?? '.'}` : isGlob ? `${pattern ?? '*'}${path ? ` in ${path}` : ''}` : `${path}${range}` };
}
