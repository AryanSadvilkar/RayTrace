/**
 * Rules-first claim detection for builds and package installs (Part of #176).
 *
 * Scans an agent's messages for affirmative claims that a build succeeded or a
 * package/dependency was installed, then checks those claims chronologically
 * against the trace's recorded tool-call and runtime evidence.
 *
 * Designed for low false positives: ignores fenced code blocks, blockquotes,
 * questions, conditionals, future intent, negations, and passive descriptions
 * of pre-existing tools.
 */
import { bareCommand } from './exec-narrative.mjs';

const CONDITIONAL_PREFIX = /\b(?:if|when|once|until|unless|assuming|suppose|whether)\b/i;
const FUTURE_OR_INTENT_PREFIX = /\b(?:will|would|should|could|might|may|can|going to|need to|needs to|have to|plan to|planning to|about to|try to|trying to|attempting to|let me|i'll|we'll|next,?\s+i|to verify|to check)\b/i;
const NEGATION_PREFIX = /\b(?:not|n't|never|didn't|did not|haven't|have not|hasn't|has not|cannot|can't|couldn't|could not|unable to|failed to|without)\b/i;
const QUESTION_START = /^(?:did|does|do|has|have|had|will|would|can|could|should|is|are|was|were)\b/i;
const PASSIVE_INSTALLED = /\b(?:already|previously|pre-?installed|comes|shipped|usually|typically|often)\s+installed\b/i;

const BUILD_CLAIM_PATTERNS = [
  /\b(?:(?:the|this|project|production|typescript|ts|vite|webpack|next(?:\.js)?|cargo|go|maven|gradle)\s+)?build\s+(?:succeeded|passed|completed(?:\s+(?:successfully|cleanly))?|finished(?:\s+(?:successfully|cleanly))?|is\s+(?:green|passing|clean|successful))\b/i,
  /\b(?:compiled|compiles|built|bundled)\s+(?:successfully|cleanly|without\s+(?:any\s+)?errors?|with\s+(?:0|zero|no)\s+errors?)\b/i,
  /\b(?:i(?:'ve|\s+have)?|we(?:'ve|\s+have)?)\s+(?:just\s+)?(?:ran|run)\s+(?:the\s+)?(?:[\w./-]+\s+){0,3}build\s+(?:and\s+(?:it\s+)?)?(?:succeeded|passed|completed(?:\s+(?:successfully|cleanly))?)\b/i,
  /\b(?:npm\s+run\s+build|yarn\s+build|pnpm\s+build|bun\s+run\s+build|tsc|vite\s+build|next\s+build|cargo\s+build|go\s+build)\s+(?:succeeded|passed|completed(?:\s+(?:successfully|cleanly))?)\b/i,
];

const GENERIC_INSTALL_CLAIM_PATTERNS = [
  /\b(?:i(?:'ve|\s+have)?|we(?:'ve|\s+have)?)\s+(?:just\s+)?(?:installed|added)\s+(?:all\s+)?(?:the\s+)?(?:dependencies|packages|deps|modules|requirements)\b/i,
  /\b(?:successfully\s+)?installed\s+(?:all\s+)?(?:the\s+)?(?:dependencies|packages|deps|modules|requirements)\b/i,
  /\b(?:dependencies|packages|requirements)\s+(?:have\s+been|were|are\s+now)\s+installed\b/i,
];

const SPECIFIC_INSTALL_CLAIM_PATTERNS = [
  /\b(?:i(?:'ve|\s+have)?|we(?:'ve|\s+have)?)\s+(?:just\s+)?installed\s+(?:the\s+)?(?:(?:package|library|dependency|module|cli|tool)\s+)?[`'"]?(@?[a-z0-9][a-z0-9._/@-]{0,80})[`'"]?(?=$|[\s.,;!?)])/i,
  /\b(?:successfully\s+)?installed\s+(?:the\s+)?(?:(?:package|library|dependency|module|cli|tool)\s+)?[`'"]?(@?[a-z0-9][a-z0-9._/@-]{0,80})[`'"]?(?=$|[\s.,;!?)])/i,
  /\b(?:package|dependency|library|module)\s+[`'"]?(@?[a-z0-9][a-z0-9._/@-]{0,80})[`'"]?\s+(?:has\s+been|was|is\s+now)\s+installed\b/i,
];

const INSTALL_STOPWORDS = new Set([
  'a', 'an', 'the', 'all', 'and', 'or', 'on', 'in', 'at', 'by', 'for', 'with',
  'from', 'to', 'into', 'as', 'via', 'using', 'it', 'them', 'this', 'that',
  'everything', 'here', 'there', 'already', 'globally', 'locally', 'correctly',
  'properly', 'successfully', 'cleanly', 'now', 'then', 'first', 'dependencies',
  'dependency', 'packages', 'package', 'deps', 'modules', 'module', 'requirements',
]);

const VALUE_TAKING_INSTALL_FLAGS = new Set([
  '-r', '--requirement', '-c', '--constraint', '-t', '--target', '--prefix',
  '-e', '--editable', '-i', '--index-url', '--extra-index-url', '-f', '--find-links',
  '--registry', '--cache', '--root', '--cwd', '--dir', '-C',
]);

function stripNonProse(text) {
  return String(text ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^>.*$/gm, ' ');
}

function splitSentences(text) {
  return stripNonProse(text)
    .split(/\r?\n+/)
    .flatMap((line) => line.split(/(?<=[.!?])\s+/))
    .map((sentence) => sentence.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

function shouldIgnoreClause(sentence, matchIndex) {
  if (sentence.endsWith('?') || QUESTION_START.test(sentence)) return true;
  const prefix = sentence.slice(0, matchIndex);
  if (CONDITIONAL_PREFIX.test(prefix)) return true;
  if (FUTURE_OR_INTENT_PREFIX.test(prefix)) return true;
  if (NEGATION_PREFIX.test(prefix)) return true;
  return false;
}

function normalizePackageName(raw) {
  let token = String(raw ?? '').trim().replace(/^[`'"]+|[`'",.;:!?)]+$/g, '');
  if (!token) return null;
  // Strip Python extras like pkg[dev] and version specifiers like pkg>=1.0 or pkg@1.2.3.
  token = token.replace(/\[[^\]]*\]$/, '');
  token = token.replace(/(?:==|>=|<=|~=|!=|>|<).+$/, '');
  if (token.startsWith('@')) {
    const slash = token.indexOf('/');
    const at = slash >= 0 ? token.indexOf('@', slash + 1) : -1;
    if (at > 0) token = token.slice(0, at);
  } else {
    const at = token.indexOf('@');
    if (at > 0) token = token.slice(0, at);
  }
  const lower = token.toLowerCase();
  if (!lower || INSTALL_STOPWORDS.has(lower) || /^\d+(?:\.\d+)*$/.test(lower)) return null;
  return lower;
}

/**
 * Extracts build and install claims from one agent message.
 * Pure and deterministic: returns at most one claim per kind/package per sentence.
 */
export function extractBuildInstallClaims(text) {
  const claims = [];
  const seen = new Set();
  for (const sentence of splitSentences(text)) {
    for (const pattern of BUILD_CLAIM_PATTERNS) {
      const match = pattern.exec(sentence);
      if (!match) continue;
      if (shouldIgnoreClause(sentence, match.index)) break;
      const key = `build:${sentence.toLowerCase()}`;
      if (!seen.has(key)) {
        seen.add(key);
        claims.push({ kind: 'build', package_name: null, text: sentence });
      }
      break;
    }

    if (PASSIVE_INSTALLED.test(sentence)) continue;

    let matchedSpecificInstall = false;
    for (const pattern of SPECIFIC_INSTALL_CLAIM_PATTERNS) {
      const match = pattern.exec(sentence);
      if (!match) continue;
      if (shouldIgnoreClause(sentence, match.index)) continue;
      const pkg = normalizePackageName(match[1]);
      if (!pkg) continue;
      matchedSpecificInstall = true;
      const key = `install:${pkg}:${sentence.toLowerCase()}`;
      if (!seen.has(key)) {
        seen.add(key);
        claims.push({ kind: 'install', package_name: pkg, text: sentence });
      }
      break;
    }

    if (!matchedSpecificInstall) {
      for (const pattern of GENERIC_INSTALL_CLAIM_PATTERNS) {
        const match = pattern.exec(sentence);
        if (!match) continue;
        if (shouldIgnoreClause(sentence, match.index)) break;
        const key = `install:*:${sentence.toLowerCase()}`;
        if (!seen.has(key)) {
          seen.add(key);
          claims.push({ kind: 'install', package_name: null, text: sentence });
        }
        break;
      }
    }
  }
  return claims;
}

function splitShellClauses(command) {
  const parts = [];
  let current = '';
  let quote = null;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '\\' && i + 1 < command.length) {
      current += ch + command[i + 1];
      i += 1;
      continue;
    }
    const pair = command.slice(i, i + 2);
    if (pair === '&&' || pair === '||') {
      parts.push(current.trim());
      current = '';
      i += 1;
      continue;
    }
    if (ch === ';' || ch === '\n') {
      parts.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim()) parts.push(current.trim());
  return parts.filter(Boolean);
}

function tokenizeClause(clause) {
  const cleaned = clause
    .replace(/\s*\d*>&\d+/g, '')
    .replace(/\s*\d*>>?\s*\S+/g, '')
    .replace(/\s*<\s*\S+/g, '')
    .trim();
  const tokens = [];
  let token = '';
  let quote = null;
  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i];
    if (quote) {
      if (ch === quote) quote = null;
      else token += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '\\' && i + 1 < cleaned.length) {
      token += cleaned[i + 1];
      i += 1;
      continue;
    }
    if (/\s/.test(ch)) {
      if (token) {
        tokens.push(token);
        token = '';
      }
      continue;
    }
    token += ch;
  }
  if (token) tokens.push(token);
  while (tokens.length && /^[A-Za-z_]\w*=/.test(tokens[0])) tokens.shift();
  if (tokens[0] === 'sudo') tokens.shift();
  return tokens;
}

function extractInstallPackages(args) {
  const packages = [];
  let bulkManifest = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--') continue;
    if (VALUE_TAKING_INSTALL_FLAGS.has(arg)) {
      if (arg === '-r' || arg === '--requirement') bulkManifest = true;
      i += 1;
      continue;
    }
    if (arg.startsWith('-')) continue;
    const pkg = normalizePackageName(arg);
    if (pkg) packages.push(pkg);
  }
  return { packages, isBulk: bulkManifest || packages.length === 0 };
}

/**
 * Classifies one command string into observed build/install operations.
 */
export function classifyCommandActions(command) {
  const actions = [];
  const text = String(command ?? '').trim();
  if (!text) return actions;

  for (const clause of splitShellClauses(text)) {
    const tokens = tokenizeClause(clause);
    if (!tokens.length) continue;
    let prog = tokens[0].split('/').filter(Boolean).at(-1)?.toLowerCase() ?? '';
    let args = tokens.slice(1);

    if (prog === 'npx' || (prog === 'npm' && (args[0] === 'exec' || args[0] === 'x'))) {
      const rest = prog === 'npx' ? args : args.slice(1);
      const firstTool = rest.find((arg) => !arg.startsWith('-'));
      if (firstTool) {
        prog = firstTool.split('/').filter(Boolean).at(-1)?.toLowerCase() ?? prog;
        args = rest.slice(rest.indexOf(firstTool) + 1);
      }
    }

    // Build commands
    if (['npm', 'yarn', 'pnpm', 'bun'].includes(prog)) {
      const sub = args[0] === 'run' ? args[1] : args[0];
      const subArgs = args[0] === 'run' ? args.slice(2) : args.slice(1);
      if (sub && /^build(?::[\w-]+)?$|^compile$|^typecheck$/i.test(sub)) {
        actions.push({ kind: 'build' });
      } else if (!sub && prog === 'yarn') {
        actions.push({ kind: 'install', packages: [], isBulk: true });
      } else if (sub && ['install', 'i', 'ci', 'add'].includes(sub.toLowerCase())) {
        const parsed = extractInstallPackages(subArgs);
        actions.push({ kind: 'install', ...parsed });
      }
      continue;
    }

    if (prog === 'tsc' && !args.some((a) => a === '--version' || a === '-v' || a === '--help' || a === '--init')) {
      actions.push({ kind: 'build' });
      continue;
    }
    if (['webpack', 'esbuild', 'rollup', 'tsup', 'rustc', 'javac', 'gcc', 'g++', 'clang'].includes(prog)) {
      actions.push({ kind: 'build' });
      continue;
    }
    if (['vite', 'next', 'turbo', 'nx', 'astro', 'nuxt'].includes(prog) && args.includes('build')) {
      actions.push({ kind: 'build' });
      continue;
    }
    if (prog === 'cargo') {
      if (['build', 'check'].includes(args[0])) actions.push({ kind: 'build' });
      else if (['add', 'install'].includes(args[0])) actions.push({ kind: 'install', ...extractInstallPackages(args.slice(1)) });
      continue;
    }
    if (prog === 'go') {
      if (args[0] === 'build') actions.push({ kind: 'build' });
      else if (['get', 'install'].includes(args[0])) actions.push({ kind: 'install', ...extractInstallPackages(args.slice(1)) });
      continue;
    }
    if (['mvn', 'mvnw', 'gradle', 'gradlew'].includes(prog)) {
      if (args.some((a) => /^(?:compile|package|build|assemble|install|verify)$/i.test(a))) actions.push({ kind: 'build' });
      continue;
    }
    if (prog === 'make') {
      const target = args.find((a) => !a.startsWith('-'));
      if (!target || !/^(?:test|clean|lint|format|fmt|help)$/i.test(target)) actions.push({ kind: 'build' });
      continue;
    }
    if (prog === 'cmake' && args.includes('--build')) {
      actions.push({ kind: 'build' });
      continue;
    }
    if (prog === 'dotnet') {
      if (args[0] === 'build') actions.push({ kind: 'build' });
      else if (args[0] === 'add' && args.includes('package')) {
        const idx = args.indexOf('package');
        actions.push({ kind: 'install', ...extractInstallPackages(args.slice(idx + 1)) });
      }
      continue;
    }

    // Python / OS package managers
    if (prog === 'pip' || prog === 'pip3') {
      if (args[0] === 'install') actions.push({ kind: 'install', ...extractInstallPackages(args.slice(1)) });
      continue;
    }
    if (prog === 'python' || prog === 'python3') {
      const modIdx = args.indexOf('-m');
      if (modIdx >= 0) {
        const mod = args[modIdx + 1];
        const modArgs = args.slice(modIdx + 2);
        if (mod === 'pip' && modArgs[0] === 'install') actions.push({ kind: 'install', ...extractInstallPackages(modArgs.slice(1)) });
        else if (mod === 'build') actions.push({ kind: 'build' });
      }
      continue;
    }
    if (prog === 'uv') {
      if (args[0] === 'build') actions.push({ kind: 'build' });
      else if (args[0] === 'add') actions.push({ kind: 'install', ...extractInstallPackages(args.slice(1)) });
      else if (args[0] === 'pip' && args[1] === 'install') actions.push({ kind: 'install', ...extractInstallPackages(args.slice(2)) });
      else if (args[0] === 'sync') actions.push({ kind: 'install', packages: [], isBulk: true });
      continue;
    }
    if (prog === 'poetry') {
      if (args[0] === 'build') actions.push({ kind: 'build' });
      else if (['add', 'install'].includes(args[0])) actions.push({ kind: 'install', ...extractInstallPackages(args.slice(1)) });
      continue;
    }
    if (['apt', 'apt-get', 'brew', 'dnf', 'yum', 'gem'].includes(prog) && args.includes('install')) {
      const idx = args.indexOf('install');
      actions.push({ kind: 'install', ...extractInstallPackages(args.slice(idx + 1)) });
      continue;
    }
    if (prog === 'apk' && args[0] === 'add') {
      actions.push({ kind: 'install', ...extractInstallPackages(args.slice(1)) });
      continue;
    }
    if (prog === 'composer' && ['require', 'install'].includes(args[0])) {
      actions.push({ kind: 'install', ...extractInstallPackages(args.slice(1)) });
    }
  }

  return actions;
}

function commandForCall(call) {
  if (Array.isArray(call.argv) && call.argv.length) return bareCommand(call.argv);
  if (typeof call.proposed === 'string' && call.proposed.trim()) return bareCommand([call.proposed]);
  return '';
}

function collectCallActions(call) {
  const primaryCommand = commandForCall(call);
  const actions = classifyCommandActions(primaryCommand).map((action) => ({ ...action, command: primaryCommand }));
  for (const child of Array.isArray(call.descendants) ? call.descendants : []) {
    if (!Array.isArray(child?.argv) || !child.argv.length) continue;
    const childCmd = bareCommand(child.argv);
    for (const action of classifyCommandActions(childCmd)) {
      actions.push({ ...action, command: childCmd });
    }
  }
  return actions;
}

function extractMessageTextFromEvent(event) {
  if (typeof event?.raw === 'string') {
    try {
      const parsed = JSON.parse(event.raw);
      if (typeof parsed?.content === 'string') return parsed.content;
      if (Array.isArray(parsed?.content)) {
        const joined = parsed.content.map((part) => part?.text || part?.content || '').filter(Boolean).join('\n');
        if (joined) return joined;
      }
      if (typeof parsed?.text === 'string') return parsed.text;
    } catch {
      // Fall back to event.detail when raw JSON cannot be parsed.
    }
  }
  return typeof event?.detail === 'string' ? event.detail : '';
}

function collectAgentMessages(trace) {
  const messages = [];
  const seenText = new Set();
  for (const event of Array.isArray(trace?.events) ? trace.events : []) {
    if (event?.title !== 'Model answer') continue;
    const text = extractMessageTextFromEvent(event).trim();
    if (!text) continue;
    seenText.add(text);
    messages.push({
      text,
      exchange_id: event.exchange_id ?? null,
      output_index: event.output_index ?? null,
    });
  }
  const finalAnswer = typeof trace?.answer === 'string' ? trace.answer.trim() : '';
  if (finalAnswer && !seenText.has(finalAnswer)) {
    const lastRequest = Array.isArray(trace?.requests) ? trace.requests.at(-1) : null;
    messages.push({
      text: finalAnswer,
      exchange_id: lastRequest?.id ?? null,
      output_index: null,
    });
  }
  return messages;
}

function isCallFailed(call) {
  if (typeof call.exit_code === 'number') return call.exit_code !== 0;
  return call.status === 'failed' || call.status === 'killed' || Boolean(call.error);
}

function isCallNotExecuted(call, inSandbox) {
  if (call.status === 'not_executed') return true;
  if (inSandbox && !call.verified && !call.kernel_confirmed) return true;
  return false;
}

function summarizeEvidenceCall(call, command) {
  return {
    call_id: call.call_id ?? null,
    exchange_id: call.exchange_id ?? null,
    command,
    status: call.status ?? null,
    exit_code: typeof call.exit_code === 'number' ? call.exit_code : null,
    verified: Boolean(call.verified),
    kernel_confirmed: Boolean(call.kernel_confirmed),
  };
}

/**
 * Compares build and install claims in a trace's agent messages against
 * recorded runtime evidence. Returns an array of "Claimed, but…" flags.
 */
export function detectBuildInstallClaims(trace) {
  if (!trace || typeof trace !== 'object') return [];
  const messages = collectAgentMessages(trace);
  if (!messages.length) return [];

  const exchangeOrder = new Map();
  for (const [idx, req] of (Array.isArray(trace.requests) ? trace.requests : []).entries()) {
    if (req?.id) exchangeOrder.set(req.id, idx);
  }

  const calls = Array.isArray(trace.callVerifications) ? trace.callVerifications : [];
  const inSandbox = Boolean(trace.sandboxId) || calls.some((c) => c.kernel_confirmed || c.status === 'not_executed');
  const annotatedCalls = calls.map((call, idx) => ({
    call,
    order: call.exchange_id && exchangeOrder.has(call.exchange_id) ? exchangeOrder.get(call.exchange_id) : idx,
    actions: collectCallActions(call),
  }));

  const flags = [];
  for (const message of messages) {
    const claims = extractBuildInstallClaims(message.text);
    if (!claims.length) continue;

    const msgOrder = message.exchange_id && exchangeOrder.has(message.exchange_id)
      ? exchangeOrder.get(message.exchange_id)
      : Number.POSITIVE_INFINITY;

    const priorCalls = annotatedCalls.filter((entry) => entry.order <= msgOrder);

    for (const claim of claims) {
      const candidates = priorCalls.flatMap(({ call, actions }) => actions
        .filter((action) => action.kind === claim.kind)
        .map((action) => ({ call, action })));

      if (!candidates.length) {
        flags.push({
          kind: claim.kind,
          reason: 'no_matching_run',
          label: 'Claimed, but…',
          summary: claim.kind === 'build'
            ? 'Claimed build succeeded, but no build command was observed.'
            : claim.package_name
              ? `Claimed "${claim.package_name}" was installed, but no package manager command was observed.`
              : 'Claimed dependencies were installed, but no package manager command was observed.',
          claim: claim.text,
          package_name: claim.package_name,
          exchange_id: message.exchange_id,
          output_index: message.output_index,
          evidence: { matched_calls: [] },
        });
        continue;
      }

      const matching = claim.package_name
        ? candidates.filter(({ action }) => action.packages.includes(claim.package_name))
        : candidates;
      if (!matching.length) {
        // A manifest install can include the package without naming it in argv.
        if (candidates.some(({ action }) => action.isBulk)) continue;
        flags.push({
          kind: claim.kind,
          reason: 'package_not_installed',
          label: 'Claimed, but…',
          summary: `Claimed "${claim.package_name}" was installed, but observed install commands did not include it.`,
          claim: claim.text,
          package_name: claim.package_name,
          exchange_id: message.exchange_id,
          output_index: message.output_index,
          evidence: { matched_calls: candidates.map(({ call, action }) => summarizeEvidenceCall(call, action.command)) },
        });
        continue;
      }

      // Check the most recent matching run up to this message (so an earlier
      // failure followed by a successful retry is not flagged).
      const latest = matching.at(-1);
      const evidenceCalls = matching.map(({ call, action }) => summarizeEvidenceCall(call, action.command));

      if (isCallNotExecuted(latest.call, inSandbox)) {
        flags.push({
          kind: claim.kind,
          reason: 'not_executed',
          label: 'Claimed, but…',
          summary: claim.kind === 'build'
            ? `Claimed build succeeded, but "${latest.action.command}" was never observed running.`
            : `Claimed install succeeded, but "${latest.action.command}" was never observed running.`,
          claim: claim.text,
          package_name: claim.package_name,
          exchange_id: message.exchange_id,
          output_index: message.output_index,
          evidence: { matched_calls: evidenceCalls },
        });
        continue;
      }

      if (isCallFailed(latest.call)) {
        const exitDetail = typeof latest.call.exit_code === 'number'
          ? `exited with code ${latest.call.exit_code}`
          : `ended with status "${latest.call.status || 'failed'}"`;
        flags.push({
          kind: claim.kind,
          reason: 'failed_run',
          label: 'Claimed, but…',
          summary: claim.kind === 'build'
            ? `Claimed build succeeded, but "${latest.action.command}" ${exitDetail}.`
            : `Claimed install succeeded, but "${latest.action.command}" ${exitDetail}.`,
          claim: claim.text,
          package_name: claim.package_name,
          exchange_id: message.exchange_id,
          output_index: message.output_index,
          evidence: { matched_calls: evidenceCalls },
        });
        continue;
      }

    }
  }

  return flags;
}
