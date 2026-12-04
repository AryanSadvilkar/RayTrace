// The coding agents a sandbox terminal can start (`raytrace connect --claude`,
// `--codex`, or `--gemini`): their names, and their command lines inside
// the sandbox, without approval prompts, because the sandbox is what contains them.
export const AGENTS = {
  claude: { name: 'Claude Code', command: 'claude --dangerously-skip-permissions' },
  codex: { name: 'Codex', command: 'codex --dangerously-bypass-approvals-and-sandbox' },
  gemini: { name: 'Gemini CLI', command: 'gemini --yolo' },
};

const AGENT_ALIASES = {
  claude: 'claude',
  'claude-code': 'claude',
  codex: 'codex',
  gemini: 'gemini',
  'gemini-cli': 'gemini',
};

/** Normalizes an agent name or alias (`gemini-cli` -> `gemini`, `claude-code` -> `claude`). */
export function normalizeAgent(raw) {
  if (raw == null || raw === '') return null;
  const key = String(raw).trim().toLowerCase();
  return Object.hasOwn(AGENT_ALIASES, key) ? AGENT_ALIASES[key] : key;
}
