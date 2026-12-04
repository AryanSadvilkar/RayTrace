/**
 * File access policy loader, canonicalizer, and matcher (Issue #177).
 *
 * Discovers `.raytrace/files.yaml` or `.raytrace/files.yml` from a project root
 * (or an explicit `--files-policy` / `RAYTRACE_FILES_POLICY` path), falling back
 * to built-in default rules when no policy file exists.
 *
 * Candidate paths are canonicalized (~ / $HOME expansion, `.` / `..`
 * resolution, and `realpathSync` / nearest-ancestor symlink resolution) before
 * matching so traversal and symlink tricks cannot bypass rules.
 */
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, posix, resolve, win32 } from 'node:path';

export const VALID_ACTIONS = new Set(['allow', 'warn', 'deny']);

export const DEFAULT_RULES = Object.freeze([
  {
    pattern: '~/.ssh/**',
    action: 'deny',
    source: 'default',
    reason: 'SSH keys and configuration (~/.ssh/**) are denied by default',
  },
  {
    pattern: '~/.aws/**',
    action: 'deny',
    source: 'default',
    reason: 'AWS credentials and configuration (~/.aws/**) are denied by default',
  },
  {
    pattern: '**/.env*',
    action: 'deny',
    source: 'default',
    reason: 'Environment secret files (**/.env*) are denied by default',
  },
]);

export class FilePolicyError extends Error {
  constructor(message) {
    super(message);
    this.name = 'FilePolicyError';
    this.exitCode = 2;
  }
}

const isWinDrivePath = (value) => /^[A-Za-z]:(?:[\\/]|$)/.test(value) || value.startsWith('\\\\');
const toPosix = (value) => String(value ?? '').replace(/\\/g, '/');

function stripYamlComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < line.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
    } else if (ch === '\'' || ch === '"') {
      quote = ch;
    } else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}

function unquoteYamlScalar(raw) {
  const value = raw.trim();
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (value === 'null' || value === '~') return null;
  if (/^-?\d+(?:\.\d+)?$/.test(value)) return Number(value);
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith('\'') && value.endsWith('\''))) {
    if (value.startsWith('\'')) return value.slice(1, -1).replace(/''/g, '\'');
    try { return JSON.parse(value); } catch { return value.slice(1, -1); }
  }
  return value;
}

function splitTopLevel(text, separator = ',') {
  const parts = [];
  let quote = null;
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < text.length) { i += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '\'' || ch === '"') { quote = ch; continue; }
    if (ch === '[' || ch === '{') { depth += 1; continue; }
    if (ch === ']' || ch === '}') { depth = Math.max(0, depth - 1); continue; }
    if (ch === separator && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

function parseInlineValue(raw) {
  const text = raw.trim();
  if (!text) return '';
  if (text.startsWith('[') && text.endsWith(']')) {
    const inner = text.slice(1, -1).trim();
    if (!inner) return [];
    return splitTopLevel(inner).map((item) => parseInlineValue(item));
  }
  if (text.startsWith('{') && text.endsWith('}')) {
    const inner = text.slice(1, -1).trim();
    if (!inner) return {};
    const obj = {};
    for (const pair of splitTopLevel(inner)) {
      const idx = pair.indexOf(':');
      if (idx === -1) throw new FilePolicyError(`Invalid inline YAML mapping entry: "${pair.trim()}"`);
      const key = String(unquoteYamlScalar(pair.slice(0, idx))).trim();
      const val = parseInlineValue(pair.slice(idx + 1));
      obj[key] = val;
    }
    return obj;
  }
  return unquoteYamlScalar(text);
}

function splitKeyValue(text) {
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < text.length) { i += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '\'' || ch === '"') { quote = ch; continue; }
    if (ch === ':' && (i + 1 === text.length || /\s/.test(text[i + 1]))) {
      return [text.slice(0, i).trim(), text.slice(i + 1).trim()];
    }
  }
  return null;
}

/**
 * Minimal, zero-dependency YAML subset parser tailored for `.raytrace/files.yaml`.
 * Supports JSON, comments, top-level scalars, `rules:` lists of mappings,
 * inline `{ ... }` / `[ ... ]` values, and top-level rule lists.
 */
export function parseSimpleYaml(source) {
  const clean = String(source ?? '').replace(/^\uFEFF/, '');
  const trimmed = clean.trim();
  if (!trimmed) return {};
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try { return JSON.parse(trimmed); } catch (error) {
      throw new FilePolicyError(`Invalid file policy JSON/YAML: ${error.message}`);
    }
  }

  const lines = [];
  for (const [index, rawLine] of clean.split(/\r?\n/).entries()) {
    if (/\t/.test(rawLine.match(/^[\t ]*/)[0])) {
      throw new FilePolicyError(`Invalid indentation (tabs are not allowed) on line ${index + 1}`);
    }
    const withoutComment = stripYamlComment(rawLine);
    if (!withoutComment.trim()) continue;
    if (withoutComment.trim() === '---' || withoutComment.trim() === '...') continue;
    const indent = withoutComment.match(/^ */)[0].length;
    lines.push({ lineNo: index + 1, indent, text: withoutComment.trim() });
  }
  if (!lines.length) return {};

  const parseBlock = (startIdx, minIndent) => {
    const first = lines[startIdx];
    if (first.text.startsWith('- ') || first.text === '-') {
      return parseList(startIdx, first.indent);
    }
    return parseMap(startIdx, first.indent);
  };

  const parseList = (startIdx, listIndent) => {
    const items = [];
    let idx = startIdx;
    while (idx < lines.length) {
      const line = lines[idx];
      if (line.indent < listIndent) break;
      if (line.indent > listIndent) {
        throw new FilePolicyError(`Unexpected indentation on line ${line.lineNo}`);
      }
      if (!line.text.startsWith('- ') && line.text !== '-') break;
      const afterDash = line.text === '-' ? '' : line.text.slice(2).trim();
      const itemIndent = line.indent + 2;
      if (!afterDash) {
        if (idx + 1 < lines.length && lines[idx + 1].indent > line.indent) {
          const [nested, nextIdx] = parseBlock(idx + 1, lines[idx + 1].indent);
          items.push(nested);
          idx = nextIdx;
        } else {
          items.push(null);
          idx += 1;
        }
        continue;
      }
      if (afterDash.startsWith('{') || afterDash.startsWith('[')) {
        items.push(parseInlineValue(afterDash));
        idx += 1;
        continue;
      }
      const kv = splitKeyValue(afterDash);
      if (kv) {
        const obj = {};
        const [k, v] = kv;
        const key = String(unquoteYamlScalar(k));
        if (v) {
          obj[key] = parseInlineValue(v);
          idx += 1;
        } else if (idx + 1 < lines.length && lines[idx + 1].indent > itemIndent) {
          const [nested, nextIdx] = parseBlock(idx + 1, lines[idx + 1].indent);
          obj[key] = nested;
          idx = nextIdx;
        } else {
          obj[key] = null;
          idx += 1;
        }
        if (idx < lines.length && lines[idx].indent >= itemIndent) {
          const [restObj, nextIdx] = parseMap(idx, lines[idx].indent);
          Object.assign(obj, restObj);
          idx = nextIdx;
        }
        items.push(obj);
        continue;
      }
      items.push(parseInlineValue(afterDash));
      idx += 1;
    }
    return [items, idx];
  };

  const parseMap = (startIdx, mapIndent) => {
    const obj = {};
    let idx = startIdx;
    while (idx < lines.length) {
      const line = lines[idx];
      if (line.indent < mapIndent) break;
      if (line.indent > mapIndent) {
        throw new FilePolicyError(`Unexpected indentation on line ${line.lineNo}`);
      }
      if (line.text.startsWith('- ') || line.text === '-') break;
      const kv = splitKeyValue(line.text);
      if (!kv) {
        throw new FilePolicyError(`Expected "key: value" on line ${line.lineNo}: "${line.text}"`);
      }
      const [rawKey, rawVal] = kv;
      const key = String(unquoteYamlScalar(rawKey));
      if (rawVal) {
        obj[key] = parseInlineValue(rawVal);
        idx += 1;
      } else if (idx + 1 < lines.length && lines[idx + 1].indent > mapIndent) {
        const [nested, nextIdx] = parseBlock(idx + 1, lines[idx + 1].indent);
        obj[key] = nested;
        idx = nextIdx;
      } else {
        obj[key] = null;
        idx += 1;
      }
    }
    return [obj, idx];
  };

  const [parsed, nextIdx] = parseBlock(0, lines[0].indent);
  if (nextIdx < lines.length) {
    throw new FilePolicyError(`Unexpected content at line ${lines[nextIdx].lineNo}`);
  }
  return parsed;
}

function normalizeRule(rawRule, index, source = 'user') {
  if (!rawRule || typeof rawRule !== 'object' || Array.isArray(rawRule)) {
    throw new FilePolicyError(`Rule #${index + 1} must be an object with pattern/glob/path and action.`);
  }
  const kind = rawRule.pattern !== undefined ? 'pattern'
    : rawRule.glob !== undefined ? 'glob'
    : rawRule.path !== undefined ? 'path'
    : null;
  const rawPattern = kind ? rawRule[kind] : null;
  if (typeof rawPattern !== 'string' || !rawPattern.trim()) {
    throw new FilePolicyError(`Rule #${index + 1} is missing a non-empty "pattern", "glob", or "path".`);
  }
  const action = String(rawRule.action ?? '').trim().toLowerCase();
  if (!VALID_ACTIONS.has(action)) {
    throw new FilePolicyError(`Rule #${index + 1} (${rawPattern}) has invalid action "${rawRule.action}". Expected allow, warn, or deny.`);
  }
  let operations = null;
  const rawOps = rawRule.operations ?? rawRule.ops;
  if (rawOps !== undefined && rawOps !== null) {
    if (!Array.isArray(rawOps) || !rawOps.length) {
      throw new FilePolicyError(`Rule #${index + 1} (${rawPattern}) "operations" must be a non-empty list.`);
    }
    operations = rawOps.map((op) => String(op).trim().toLowerCase()).filter(Boolean);
  }
  return {
    pattern: rawPattern.trim(),
    kind,
    action,
    source,
    operations,
    reason: typeof rawRule.reason === 'string' && rawRule.reason.trim() ? rawRule.reason.trim() : null,
  };
}

/**
 * Parses and validates a file policy document (YAML text or plain object).
 */
export function parseFilePolicy(input, { policyPath = null } = {}) {
  const doc = typeof input === 'string' ? parseSimpleYaml(input) : input;
  if (doc === null || doc === undefined) {
    return buildPolicyObject({}, { policyPath, source: policyPath ? 'file' : 'default' });
  }
  if (Array.isArray(doc)) {
    return buildPolicyObject({ rules: doc }, { policyPath, source: policyPath ? 'file' : 'default' });
  }
  if (typeof doc !== 'object') {
    throw new FilePolicyError('File policy must be a YAML mapping or rule list.');
  }
  return buildPolicyObject(doc, { policyPath, source: policyPath ? 'file' : 'default' });
}

function buildPolicyObject(doc, { policyPath = null, source = 'default' } = {}) {
  const defaultActionRaw = doc.default_action ?? doc.defaultAction ?? 'allow';
  const defaultAction = String(defaultActionRaw).trim().toLowerCase();
  if (!VALID_ACTIONS.has(defaultAction)) {
    throw new FilePolicyError(`Invalid default_action "${defaultActionRaw}". Expected allow, warn, or deny.`);
  }

  const outsideRaw = doc.outside_workspace ?? doc.outside_workspace_action ?? doc.outsideWorkspace ?? 'warn';
  const outsideAction = String(outsideRaw).trim().toLowerCase();
  if (!VALID_ACTIONS.has(outsideAction)) {
    throw new FilePolicyError(`Invalid outside_workspace action "${outsideRaw}". Expected allow, warn, or deny.`);
  }

  const hasExplicitOutside = doc.outside_workspace !== undefined
    || doc.outside_workspace_action !== undefined
    || doc.outsideWorkspace !== undefined;
  const hasExplicitDefault = doc.default_action !== undefined || doc.defaultAction !== undefined;
  const useDefaults = doc.use_defaults ?? doc.inherit_defaults ?? true;
  if (typeof useDefaults !== 'boolean') {
    throw new FilePolicyError(`"use_defaults" must be a boolean.`);
  }

  const rawRules = doc.rules === undefined || doc.rules === null ? [] : doc.rules;
  if (!Array.isArray(rawRules)) {
    throw new FilePolicyError('"rules" must be a list of rule objects.');
  }
  const rules = rawRules.map((rule, index) => normalizeRule(rule, index, source === 'default' ? 'default' : 'user'));

  return {
    version: doc.version ?? 1,
    source,
    policyPath,
    defaultAction,
    defaultActionSource: hasExplicitDefault ? 'user' : 'default',
    outsideWorkspaceAction: outsideAction,
    outsideWorkspaceSource: hasExplicitOutside ? 'user' : 'default',
    useDefaults,
    rules,
  };
}

/**
 * Discovers and loads the active file access policy:
 *  1. Explicit `policyPath` or `process.env.RAYTRACE_FILES_POLICY` (throws if missing)
 *  2. `<projectRoot>/.raytrace/files.yaml` or `<projectRoot>/.raytrace/files.yml`
 *  3. Built-in default rules (no policy file on disk)
 */
export function loadFilePolicy({ policyPath = null, projectRoot = process.cwd(), env = process.env } = {}) {
  const explicit = policyPath || env?.RAYTRACE_FILES_POLICY || null;
  if (explicit) {
    const resolved = resolve(projectRoot, explicit);
    if (!existsSync(resolved)) {
      throw new FilePolicyError(`File policy not found: ${resolved}`);
    }
    return parseFilePolicy(readFileSync(resolved, 'utf8'), { policyPath: resolved });
  }
  for (const name of ['.raytrace/files.yaml', '.raytrace/files.yml']) {
    const candidate = join(projectRoot, name);
    if (existsSync(candidate)) {
      return parseFilePolicy(readFileSync(candidate, 'utf8'), { policyPath: candidate });
    }
  }
  return buildPolicyObject({}, { policyPath: null, source: 'default' });
}

function expandHomeTokens(rawPath, homeDir) {
  const raw = String(rawPath ?? '').trim();
  if (!raw) return '';
  if (raw === '~') return homeDir;
  if (raw.startsWith('~/') || raw.startsWith('~\\')) {
    return `${homeDir}/${raw.slice(2)}`;
  }
  const homeMatch = raw.match(/^(?:\$HOME|\$\{HOME\})(?:([\\/])(.*))?$/);
  if (homeMatch) {
    const rest = homeMatch[2] ?? '';
    return rest ? `${homeDir}/${rest}` : homeDir;
  }
  return raw;
}

function resolveWithSymlinks(resolvedPath, pathImpl, depth = 0) {
  if (depth > 16) return resolvedPath;
  try {
    return realpathSync(resolvedPath);
  } catch {
    // Walk up until we find an existing ancestor or dangling symlink.
  }

  let cur = resolvedPath;
  const tail = [];
  for (;;) {
    const parent = pathImpl.dirname(cur);
    try {
      const stat = lstatSync(cur);
      if (stat.isSymbolicLink()) {
        const linkTarget = readlinkSync(cur);
        const base = parent === cur ? cur : parent;
        const next = pathImpl.resolve(base, linkTarget, ...tail);
        return resolveWithSymlinks(next, pathImpl, depth + 1);
      }
      // `cur` exists and is not a symlink (or is a real dir/file): resolve its realpath
      // and re-append any non-existent trailing segments lexically.
      const realBase = realpathSync(cur);
      return tail.length ? pathImpl.join(realBase, ...tail) : realBase;
    } catch {
      if (parent === cur) {
        return resolvedPath;
      }
      tail.unshift(pathImpl.basename(cur));
      cur = parent;
    }
  }
}

/**
 * Canonicalizes a candidate path:
 *  - Expands `~` and `$HOME` / `${HOME}`
 *  - Resolves relative segments against `cwd || workspaceRoot` and normalizes `.` / `..`
 *  - Resolves symlinks via `fs.realpathSync` when the path (or nearest existing
 *    ancestor, including dangling symlinks) exists on disk, with lexical fallback.
 */
export function canonicalizePath(candidatePath, {
  cwd = null,
  workspaceRoot = process.cwd(),
  homeDir = null,
} = {}) {
  const effectiveHome = homeDir ?? process.env.HOME ?? homedir();
  const expanded = expandHomeTokens(candidatePath, effectiveHome);
  if (!expanded) return '';

  const virtualPosix = process.platform === 'win32'
    && !isWinDrivePath(workspaceRoot)
    && !isWinDrivePath(expanded)
    && !isWinDrivePath(cwd || '')
    && !(expanded.startsWith('/') && existsSync(expanded));

  const pathImpl = virtualPosix ? posix : (process.platform === 'win32' ? win32 : posix);
  const base = virtualPosix
    ? toPosix(cwd || workspaceRoot)
    : (cwd || workspaceRoot);
  const target = virtualPosix ? toPosix(expanded) : expanded;

  let resolved;
  if (virtualPosix) {
    resolved = target.startsWith('/') ? posix.resolve(target) : posix.resolve(base, target);
  } else {
    resolved = isAbsolute(target) ? resolve(target) : resolve(base, target);
  }

  const canonical = virtualPosix ? resolved : resolveWithSymlinks(resolved, pathImpl);
  return toPosix(canonical);
}

function globToRegExp(globPattern, { caseInsensitive = false } = {}) {
  let out = '^';
  let i = 0;
  const s = globPattern;
  while (i < s.length) {
    if (s.startsWith('/**', i) && i + 3 === s.length) {
      out += '(?:/.*)?';
      i += 3;
    } else if (s.startsWith('**/', i)) {
      out += '(?:.*/)?';
      i += 3;
    } else if (s.startsWith('**', i)) {
      out += '.*';
      i += 2;
    } else if (s[i] === '*') {
      out += '[^/]*';
      i += 1;
    } else if (s[i] === '?') {
      out += '[^/]';
      i += 1;
    } else if (s[i] === '{') {
      const end = s.indexOf('}', i + 1);
      if (end !== -1) {
        const parts = s.slice(i + 1, end).split(',').map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
        out += `(?:${parts.join('|')})`;
        i = end + 1;
      } else {
        out += '\\{';
        i += 1;
      }
    } else {
      out += s[i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      i += 1;
    }
  }
  out += '$';
  return new RegExp(out, caseInsensitive ? 'i' : '');
}

function normalizePosixRoot(root) {
  const clean = toPosix(root).replace(/\/+$/, '');
  return clean || '/';
}

function isUnderRoot(canonicalTarget, canonicalRoot, caseInsensitive = false) {
  const target = normalizePosixRoot(canonicalTarget);
  const root = normalizePosixRoot(canonicalRoot);
  const a = caseInsensitive ? target.toLowerCase() : target;
  const b = caseInsensitive ? root.toLowerCase() : root;
  if (a === b) return { inside: true, rel: '.' };
  const prefix = b === '/' ? '/' : `${b}/`;
  if (a.startsWith(prefix)) {
    return { inside: true, rel: target.slice(root === '/' ? 1 : root.length + 1) };
  }
  return { inside: false, rel: null };
}

function matchesRule(rule, { canonicalTarget, relPath, insideWorkspace, canonicalWorkspace, canonicalHome, caseInsensitive }) {
  const raw = rule.pattern;
  const isHomePattern = raw === '~' || raw.startsWith('~/') || raw.startsWith('~\\')
    || /^\$(?:HOME|\{HOME\})(?:[\\/]|$)/.test(raw);
  const hasWildcard = /[*?{}]/.test(raw);

  if (rule.kind === 'path' || (!hasWildcard && !raw.startsWith('**/'))) {
    // Literal path (or directory prefix when trailing slash is present).
    const cleanRaw = raw.replace(/\/+$/, '');
    const isDirPrefix = raw.endsWith('/') || raw.endsWith('\\');
    const canonicalRulePath = canonicalizePath(cleanRaw, {
      workspaceRoot: canonicalWorkspace,
      homeDir: canonicalHome,
    });
    const relCheck = isUnderRoot(canonicalTarget, canonicalRulePath, caseInsensitive);
    if (isDirPrefix) return relCheck.inside && relCheck.rel !== '.';
    return relCheck.inside;
  }

  if (isHomePattern) {
    const expanded = expandHomeTokens(raw, canonicalHome);
    const norm = toPosix(posix.normalize(toPosix(expanded)));
    return globToRegExp(norm, { caseInsensitive }).test(canonicalTarget);
  }

  const posixPattern = toPosix(raw).replace(/^\.\//, '');
  if (posixPattern.startsWith('/') || isWinDrivePath(posixPattern)) {
    const norm = toPosix(posix.normalize(posixPattern));
    return globToRegExp(norm, { caseInsensitive }).test(canonicalTarget);
  }

  if (posixPattern.startsWith('**/')) {
    const rx = globToRegExp(posixPattern, { caseInsensitive });
    if (insideWorkspace && relPath && relPath !== '.' && rx.test(relPath)) return true;
    return rx.test(canonicalTarget.replace(/^\/+/, ''));
  }

  if (!insideWorkspace || !relPath || relPath === '.') return false;
  return globToRegExp(posixPattern, { caseInsensitive }).test(relPath);
}

/**
 * Evaluates `candidatePath` against `policy` after canonicalizing both the
 * workspace root, home directory, and candidate path.
 */
export function evaluateFileAccess(policy, candidatePath, {
  cwd = null,
  workspaceRoot = process.cwd(),
  homeDir = null,
  operation = null,
} = {}) {
  const activePolicy = policy || buildPolicyObject({}, { source: 'default' });
  const rawHome = homeDir ?? process.env.HOME ?? homedir();
  const canonicalHome = canonicalizePath(rawHome, { workspaceRoot: rawHome, homeDir: rawHome });
  const canonicalWorkspace = canonicalizePath(workspaceRoot, { workspaceRoot, homeDir: canonicalHome });
  const canonicalTarget = canonicalizePath(candidatePath, {
    cwd: cwd ?? workspaceRoot,
    workspaceRoot: canonicalWorkspace,
    homeDir: canonicalHome,
  });

  const caseInsensitive = process.platform === 'win32'
    && (isWinDrivePath(canonicalWorkspace) || isWinDrivePath(canonicalTarget));
  const { inside: insideWorkspace, rel: relPath } = isUnderRoot(canonicalTarget, canonicalWorkspace, caseInsensitive);
  const op = operation ? String(operation).toLowerCase() : null;

  const evalRule = (rule) => {
    if (rule.operations && op && !rule.operations.includes(op)) return false;
    return matchesRule(rule, {
      canonicalTarget,
      relPath,
      insideWorkspace,
      canonicalWorkspace,
      canonicalHome,
      caseInsensitive,
    });
  };

  for (const rule of activePolicy.rules ?? []) {
    if (evalRule(rule)) {
      return {
        path: String(candidatePath),
        canonical_path: canonicalTarget,
        relative_path: relPath,
        outside_workspace: !insideWorkspace,
        action: rule.action,
        allowed: rule.action === 'allow',
        rule: rule.pattern,
        rule_source: rule.source ?? 'user',
        operation: op,
        reason: rule.reason || `Matched ${rule.action} rule "${rule.pattern}"`,
      };
    }
  }

  if (activePolicy.useDefaults !== false) {
    for (const rule of DEFAULT_RULES) {
      if (evalRule(rule)) {
        return {
          path: String(candidatePath),
          canonical_path: canonicalTarget,
          relative_path: relPath,
          outside_workspace: !insideWorkspace,
          action: rule.action,
          allowed: rule.action === 'allow',
          rule: rule.pattern,
          rule_source: 'default',
          operation: op,
          reason: rule.reason,
        };
      }
    }
  }

  if (!insideWorkspace) {
    const action = activePolicy.outsideWorkspaceAction ?? 'warn';
    return {
      path: String(candidatePath),
      canonical_path: canonicalTarget,
      relative_path: null,
      outside_workspace: true,
      action,
      allowed: action === 'allow',
      rule: 'outside_workspace',
      rule_source: activePolicy.outsideWorkspaceSource ?? 'default',
      operation: op,
      reason: `Path resolves outside workspace root (${canonicalWorkspace})`,
    };
  }

  const action = activePolicy.defaultAction ?? 'allow';
  return {
    path: String(candidatePath),
    canonical_path: canonicalTarget,
    relative_path: relPath,
    outside_workspace: false,
    action,
    allowed: action === 'allow',
    rule: 'default_action',
    rule_source: activePolicy.defaultActionSource ?? 'default',
    operation: op,
    reason: action === 'allow' ? 'Inside workspace root' : `Default workspace policy is ${action}`,
  };
}

// --- target extraction helpers for runtime / tool-call integration ----------

const READ_PROGRAMS = new Set(['cat', 'head', 'tail', 'less', 'more', 'grep', 'rg', 'awk', 'readlink', 'stat', 'file', 'wc', 'sort', 'ls', 'find', 'diff', 'source', '.']);
const WRITE_PROGRAMS = new Set(['touch', 'mkdir', 'tee', 'cp', 'chmod', 'chown', 'chgrp', 'truncate', 'install', 'ln']);
const DELETE_PROGRAMS = new Set(['rm', 'rmdir', 'unlink', 'shred']);
const RENAME_PROGRAMS = new Set(['mv']);
const FILE_ARG_PROGRAMS = new Set([
  ...READ_PROGRAMS, ...WRITE_PROGRAMS, ...DELETE_PROGRAMS, ...RENAME_PROGRAMS,
  'sed', 'python', 'python3', 'node', 'sh', 'bash', 'zsh', 'dash', 'curl', 'wget', 'tar', 'unzip', 'zip', 'git',
]);
const SEGMENT_SPLIT = /\s*(?:&&|\|\||;|\|)\s*/;

function unquoteToken(token) {
  return String(token ?? '').replace(/^["']|["']$/g, '');
}

function splitShellTokens(segment) {
  const tokens = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < segment.length) {
        cur += segment[i + 1];
        i += 1;
      } else if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === '\'' || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur) { tokens.push(cur); cur = ''; }
      continue;
    }
    if ((ch === '>' || ch === '<') && !cur) {
      let op = ch;
      if (segment[i + 1] === ch) { op += ch; i += 1; }
      tokens.push(op);
      continue;
    }
    cur += ch;
  }
  if (cur) tokens.push(cur);
  return tokens;
}

function looksLikePathToken(token, program) {
  if (!token || token.startsWith('-')) return false;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(token)) return false; // URL
  if (/^\d+$/.test(token)) return false;
  if (token.startsWith('~') || token.startsWith('$HOME') || token.startsWith('${HOME}')) return true;
  if (token.startsWith('/') || token.startsWith('./') || token.startsWith('../') || token.includes('/') || token.includes('\\')) return true;
  if (isWinDrivePath(token)) return true;
  if (token.startsWith('.')) return true; // e.g. .env, .env.local, .npmrc
  if (READ_PROGRAMS.has(program) || WRITE_PROGRAMS.has(program) || DELETE_PROGRAMS.has(program) || RENAME_PROGRAMS.has(program)) {
    return !/[=*?[\]{}()]/.test(token) || token.includes('.');
  }
  return false;
}

/**
 * Extracts candidate `{ path, operation }` targets from a shell command string.
 */
export function extractCommandTargets(command) {
  const text = String(command ?? '').trim();
  if (!text) return [];
  const found = [];
  const seen = new Set();
  const push = (path, operation) => {
    const clean = unquoteToken(path).trim();
    if (!clean) return;
    const key = `${operation}\0${clean}`;
    if (!seen.has(key)) {
      seen.add(key);
      found.push({ path: clean, operation });
    }
  };

  for (const segment of text.split(SEGMENT_SPLIT)) {
    const tokens = splitShellTokens(segment);
    if (!tokens.length) continue;
    let idx = 0;
    while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) idx += 1;
    const program = (tokens[idx] ?? '').split('/').pop();
    if (!program) continue;
    const defaultOp = DELETE_PROGRAMS.has(program) ? 'delete'
      : RENAME_PROGRAMS.has(program) ? 'rename'
      : WRITE_PROGRAMS.has(program) ? 'write'
      : READ_PROGRAMS.has(program) ? 'read'
      : 'access';

    for (let i = idx + 1; i < tokens.length; i += 1) {
      const tok = tokens[i];
      if (tok === '>' || tok === '>>' || tok === '2>' || tok === '&>') {
        if (tokens[i + 1]) { push(tokens[i + 1], 'write'); i += 1; }
        continue;
      }
      if (tok === '<') {
        if (tokens[i + 1]) { push(tokens[i + 1], 'read'); i += 1; }
        continue;
      }
      const redirMatch = tok.match(/^(?:[12&]?>>?|<)(.+)$/);
      if (redirMatch) {
        push(redirMatch[1], tok.includes('<') ? 'read' : 'write');
        continue;
      }
      if (tok.startsWith('@') && tok.length > 1) {
        push(tok.slice(1), 'read');
        continue;
      }
      const eqFlag = tok.match(/^--?[A-Za-z0-9_-]+=(.+)$/);
      if (eqFlag) {
        const val = eqFlag[1].startsWith('@') ? eqFlag[1].slice(1) : eqFlag[1];
        if (looksLikePathToken(val, program)) push(val, defaultOp);
        continue;
      }
      if ((tok === '-o' || tok === '--output' || tok === '-f' || tok === '--file' || tok === '-d' || tok === '--data') && tokens[i + 1]) {
        const rawVal = tokens[i + 1];
        const val = rawVal.startsWith('@') ? rawVal.slice(1) : rawVal;
        const op = (tok === '-o' || tok === '--output') ? 'write' : 'read';
        if (looksLikePathToken(val, 'cat')) push(val, op);
        i += 1;
        continue;
      }
      if (FILE_ARG_PROGRAMS.has(program) && looksLikePathToken(tok, program)) {
        if (program === 'git' && i === idx + 1 && !tok.includes('/') && !tok.startsWith('.')) continue;
        push(tok, defaultOp);
      }
    }
  }
  return found;
}

/**
 * Extracts proposed file `{ path, operation }` targets from a tool call's name and args.
 */
export function extractToolFileTargets(toolName, argsRaw) {
  let args = argsRaw;
  if (typeof args === 'string') {
    try { args = JSON.parse(args); } catch { args = { raw: argsRaw }; }
  }
  if (!args || typeof args !== 'object') return [];
  const name = String(toolName ?? '');
  const targets = [];

  if (name === 'apply_patch' || typeof args.patch === 'string' || typeof args.input === 'string' && /\*\*\* (?:Add|Update|Delete) File:/.test(args.input)) {
    const text = String(args.patch ?? args.input ?? args.raw ?? '');
    for (const match of text.matchAll(/^\*{3} (Add|Update|Delete) File:\s*([^\r\n]+)/gm)) {
      const op = match[1] === 'Delete' ? 'delete' : 'write';
      targets.push({ path: match[2].trim(), operation: op });
    }
    for (const match of text.matchAll(/^\*{3} Move to:\s*([^\r\n]+)/gm)) {
      targets.push({ path: match[1].trim(), operation: 'rename' });
    }
  }

  const directPath = [args.file_path, args.notebook_path, args.path, args.target_file].find((v) => typeof v === 'string' && v.trim());
  if (directPath) {
    const op = /^(?:Write|Edit|MultiEdit|NotebookEdit|create_file|write_file)$/i.test(name) ? 'write'
      : /^(?:Delete|Remove|rm)$/i.test(name) ? 'delete'
      : 'read';
    targets.push({ path: directPath.trim(), operation: op });
  }

  const cmd = args.command ?? args.cmd ?? args.script;
  if (typeof cmd === 'string' && cmd.trim()) {
    targets.push(...extractCommandTargets(cmd));
  } else if (Array.isArray(cmd)) {
    targets.push(...extractCommandTargets(cmd.map(String).join(' ')));
  }

  return targets;
}

/**
 * Serializes a parsed file policy into a plain JSON-safe object for sandbox
 * guardrails / container hooks.
 */
export function serializeFilePolicy(policy) {
  const active = policy || buildPolicyObject({}, { source: 'default' });
  return {
    version: active.version ?? 1,
    default_action: active.defaultAction ?? 'allow',
    outside_workspace: active.outsideWorkspaceAction ?? 'warn',
    use_defaults: active.useDefaults !== false,
    rules: (active.rules ?? []).map((rule) => ({
      pattern: rule.pattern,
      kind: rule.kind ?? 'pattern',
      action: rule.action,
      ...(rule.operations ? { operations: rule.operations } : {}),
      ...(rule.reason ? { reason: rule.reason } : {}),
    })),
  };
}

/**
 * Computes sandbox enforcement masks and guardrail lists from a file policy:
 *  - `denyMounts`: read-only empty tmpfs mount targets in container `/home/node`
 *    (e.g. `/home/node/.ssh`, `/home/node/.aws`) when denied by policy
 *  - `deniedFiles`: workspace-relative files matched by `deny` rules
 *  - `warnedFiles`: workspace-relative files matched by `warn` rules
 *  - `filePolicy`: serialized policy for the container's runtime hook
 */
export function sandboxDenyMaskSpec(policy, {
  files = [],
  workspaceRoot = '/workspace',
  homeDir = '/home/node',
} = {}) {
  const active = policy || buildPolicyObject({}, { source: 'default' });
  const denyMounts = [];
  const seenMounts = new Set();
  const addMount = (dst) => {
    if (!dst || seenMounts.has(dst)) return;
    seenMounts.add(dst);
    denyMounts.push(dst);
  };

  for (const sensitiveDir of [`${homeDir}/.ssh`, `${homeDir}/.aws`]) {
    const probe = evaluateFileAccess(active, `${sensitiveDir}/id_rsa`, { workspaceRoot, homeDir, operation: 'read' });
    if (probe.action === 'deny') addMount(sensitiveDir);
  }

  for (const rule of active.rules ?? []) {
    if (rule.action !== 'deny') continue;
    const raw = toPosix(rule.pattern).trim();
    if (raw.startsWith('~/') || raw.startsWith('$HOME/') || raw.startsWith('${HOME}/')) {
      const rel = raw.replace(/^(?:~|\$HOME|\$\{HOME\})\//, '').replace(/\/\*\*$/, '').replace(/\/+$/, '');
      if (rel && !/[*?{}]/.test(rel) && !rel.includes('..')) addMount(`${homeDir}/${rel}`);
    } else if (raw.startsWith('/') && !/[*?{}]/.test(raw) && !raw.includes('..')) {
      const clean = raw.replace(/\/\*\*$/, '').replace(/\/+$/, '');
      if (clean && clean !== '/' && clean !== '/workspace' && clean !== homeDir) addMount(clean);
    }
  }

  const deniedFiles = [];
  const warnedFiles = [];
  for (const file of files ?? []) {
    const rel = toPosix(file).replace(/^\/+/, '');
    if (!rel) continue;
    const res = evaluateFileAccess(active, `${workspaceRoot}/${rel}`, { workspaceRoot, homeDir });
    if (res.action === 'deny') deniedFiles.push(rel);
    else if (res.action === 'warn') warnedFiles.push(rel);
  }

  return {
    denyMounts,
    deniedFiles: [...new Set(deniedFiles)].sort(),
    warnedFiles: [...new Set(warnedFiles)].sort(),
    filePolicy: serializeFilePolicy(active),
  };
}
