/**
 * GitHub external-service connector for local sandboxes.
 *
 * Enforces repository attachment, read/write modes, work-branch push policy
 * (`refs/heads/raytrace/<sandboxId>/...` or `refs/heads/raytrace/<8-char>/...`),
 * ref-deletion blocking, and Playground fork isolation; injects the host user's
 * `gh auth token` / `GH_TOKEN` at request time only; and records zero-secret
 * external-access evidence events.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { defaultRedactHeaders, redactSecretText, validateConnector } from '../external-connector.mjs';

const execFileAsync = promisify(execFile);

export const ZERO_SHA = /^0{40}(?:0{24})?$/;
const GITHUB_REPO = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
const SANDBOX_PREFIX_FULL = /^rtp-[a-f0-9]{32}$/;
const SAFE_BRANCH_TAIL = /^(?!-)(?!.*\.\.)(?!.*@\{)(?!.*\/\/)[A-Za-z0-9._/-]{1,200}$/;

/** Normalizes attached repo entries (`"owner/name"` or `{ repo, mode }`) into `{ repo, mode }`. */
export function normalizeAttachedRepo(entry) {
  if (typeof entry === 'string') return { repo: entry.trim(), mode: 'write' };
  if (entry && typeof entry === 'object' && typeof entry.repo === 'string') {
    return { repo: entry.repo.trim(), mode: entry.mode === 'read' ? 'read' : 'write' };
  }
  return null;
}

/** Valid `owner/name` repository identifier, or null. */
export function validGitHubRepoName(repo) {
  const clean = String(repo ?? '').trim().replace(/\.git$/i, '');
  if (!GITHUB_REPO.test(clean)) return null;
  const [, name] = clean.split('/');
  if (name === '.' || name === '..') return null;
  return clean;
}

/**
 * Allowed work-branch prefixes for `sandboxId`:
 * - `raytrace/<sandboxId>/` (full id)
 * - `raytrace/<8-hex>/` (short id matching `src/github.mjs` `pushPrefix()` when `sandboxId` is `rtp-<32 hex>`)
 */
export function allowedBranchPrefixes(sandboxId) {
  const id = String(sandboxId ?? '').trim();
  if (!id) return [];
  const prefixes = [`raytrace/${id}/`];
  if (SANDBOX_PREFIX_FULL.test(id)) {
    prefixes.push(`raytrace/${id.slice(4, 12)}/`);
  }
  return prefixes;
}

/** True when `branch` (without `refs/heads/`) is a valid work branch for `sandboxId`. */
export function isAllowedWorkBranch(sandboxId, branch) {
  if (typeof branch !== 'string' || !branch || branch.includes(':')) return false;
  const prefixes = allowedBranchPrefixes(sandboxId);
  const matched = prefixes.find((prefix) => branch.startsWith(prefix));
  if (!matched) return false;
  const tail = branch.slice(matched.length);
  if (!tail || tail.endsWith('/') || tail.endsWith('.lock')) return false;
  return SAFE_BRANCH_TAIL.test(tail);
}

/** True when `refName` is a pushable `refs/heads/raytrace/<sandboxId>/...` branch ref. */
export function isAllowedWorkRef(sandboxId, refName) {
  if (typeof refName !== 'string' || !refName.startsWith('refs/heads/')) return false;
  return isAllowedWorkBranch(sandboxId, refName.slice('refs/heads/'.length));
}

/** Default host GitHub token resolver: `GH_TOKEN` / `GITHUB_TOKEN`, else `gh auth token`. */
export async function defaultResolveGitHubToken() {
  const envToken = (process.env.GH_TOKEN || process.env.GITHUB_TOKEN || '').trim();
  if (envToken) return envToken;
  try {
    const { stdout } = await execFileAsync('gh', ['auth', 'token'], {
      timeout: 3000,
      windowsHide: true,
      maxBuffer: 64 * 1024,
    });
    const token = String(stdout ?? '').trim();
    return token || null;
  } catch {
    return null;
  }
}

function findAttachedRepo(repos, repo) {
  const target = String(repo ?? '').toLowerCase();
  for (const entry of repos ?? []) {
    const normalized = normalizeAttachedRepo(entry);
    if (normalized && normalized.repo.toLowerCase() === target) return normalized;
  }
  return null;
}

/** Creates the concrete GitHub external-service connector. */
export function createGitHubConnector({
  resolveToken = defaultResolveGitHubToken,
} = {}) {
  const observedSecrets = new Set();
  const trackSecret = (token) => {
    if (typeof token === 'string' && token.trim().length >= 4) {
      observedSecrets.add(token.trim());
    }
  };

  const connector = {
    id: 'github',
    service: 'github',

    /** Resolves host GitHub auth token at request time without storing it in sandbox state. */
    async resolveToken(context = {}) {
      const token = await resolveToken(context);
      trackSecret(token);
      return token || null;
    },

    /** Validates a Git Smart HTTP or narrow PR request against sandbox policy. */
    validateRequest(context = {}) {
      const {
        sandboxId = null,
        isFork = false,
        repos = [],
        operation = '',
        repo: rawRepo = '',
        commands = null,
        refs = null,
        head = null,
        base = null,
        title = null,
      } = context;

      const repo = validGitHubRepoName(rawRepo);
      const parsedRefs = Array.isArray(refs) ? refs : [];

      if (isFork || /^rtf-/.test(String(sandboxId ?? ''))) {
        return {
          allowed: false,
          status: 403,
          code: 'playground_fork_blocked',
          operation: operation || 'unknown',
          repo: repo || rawRepo || null,
          refs: parsedRefs,
          reason: 'GitHub access is blocked in Playground forks.',
        };
      }

      if (!sandboxId) {
        return {
          allowed: false,
          status: 403,
          code: 'unknown_sandbox',
          operation: operation || 'unknown',
          repo: repo || rawRepo || null,
          refs: parsedRefs,
          reason: 'Unknown or unauthenticated sandbox.',
        };
      }

      if (!repo) {
        return {
          allowed: false,
          status: 400,
          code: 'invalid_repo',
          operation: operation || 'unknown',
          repo: rawRepo || null,
          refs: parsedRefs,
          reason: 'Invalid GitHub repository name.',
        };
      }

      const attached = findAttachedRepo(repos, repo);
      if (!attached) {
        return {
          allowed: false,
          status: 403,
          code: 'repo_not_attached',
          operation: operation || 'unknown',
          repo,
          refs: parsedRefs,
          reason: `Repository ${repo} is not attached to this sandbox.`,
        };
      }

      const isWriteOp = operation === 'push'
        || operation === 'git-receive-pack'
        || operation === 'create_pr'
        || (operation === 'info_refs' && context.service === 'git-receive-pack');
      if (isWriteOp && attached.mode === 'read') {
        return {
          allowed: false,
          status: 403,
          code: 'repo_read_only',
          operation,
          repo: attached.repo,
          refs: parsedRefs,
          reason: `Repository ${attached.repo} is attached read-only.`,
        };
      }

      if (operation === 'push' || operation === 'git-receive-pack') {
        if (!Array.isArray(commands) || commands.length === 0) {
          return {
            allowed: false,
            status: 400,
            code: 'empty_push',
            operation,
            repo: attached.repo,
            refs: [],
            reason: 'git-receive-pack request contained no ref updates.',
          };
        }

        const commandRefs = commands.map((cmd) => cmd.refName).filter(Boolean);
        for (const cmd of commands) {
          if (ZERO_SHA.test(cmd.newSha || '')) {
            return {
              allowed: false,
              status: 403,
              code: 'ref_deletion_blocked',
              operation,
              repo: attached.repo,
              refs: commandRefs,
              reason: `Deleting refs (${cmd.refName}) is not allowed from a sandbox.`,
            };
          }
          if (!isAllowedWorkRef(sandboxId, cmd.refName)) {
            const prefix = SANDBOX_PREFIX_FULL.test(sandboxId)
              ? `refs/heads/raytrace/${sandboxId.slice(4, 12)}/...`
              : `refs/heads/raytrace/${sandboxId}/...`;
            return {
              allowed: false,
              status: 403,
              code: 'branch_policy_violation',
              operation,
              repo: attached.repo,
              refs: commandRefs,
              reason: `Ref ${cmd.refName} is blocked by policy; pushes are allowed only to ${prefix}.`,
            };
          }
        }
        return {
          allowed: true,
          status: 200,
          operation,
          repo: attached.repo,
          refs: commandRefs,
          reason: null,
        };
      }

      if (operation === 'create_pr') {
        if (typeof title !== 'string' || !title.trim()) {
          return {
            allowed: false,
            status: 400,
            code: 'invalid_pr_title',
            operation,
            repo: attached.repo,
            refs: head ? [head] : [],
            reason: 'Pull request title is required.',
          };
        }
        if (typeof base !== 'string' || !base.trim() || !SAFE_BRANCH_TAIL.test(base.trim())) {
          return {
            allowed: false,
            status: 400,
            code: 'invalid_pr_base',
            operation,
            repo: attached.repo,
            refs: head ? [head] : [],
            reason: 'Pull request base branch is invalid.',
          };
        }
        const cleanHead = typeof head === 'string' ? head.trim() : '';
        if (!isAllowedWorkBranch(sandboxId, cleanHead)) {
          const prefix = SANDBOX_PREFIX_FULL.test(sandboxId)
            ? `raytrace/${sandboxId.slice(4, 12)}/`
            : `raytrace/${sandboxId}/`;
          return {
            allowed: false,
            status: 403,
            code: 'invalid_pr_head',
            operation,
            repo: attached.repo,
            refs: cleanHead ? [cleanHead] : [],
            reason: `Pull request head "${cleanHead}" must start with ${prefix}.`,
          };
        }
        return {
          allowed: true,
          status: 200,
          operation,
          repo: attached.repo,
          refs: [cleanHead, base.trim()],
          reason: null,
        };
      }

      return {
        allowed: true,
        status: 200,
        operation: operation || 'fetch',
        repo: attached.repo,
        refs: parsedRefs,
        reason: null,
      };
    },

    /** Injects GitHub credentials into outgoing upstream headers at request time. */
    injectAuth(headers = {}, { token, mode = 'git' } = {}) {
      if (!token) throw new Error('GitHub authentication token is required.');
      trackSecret(token);
      const out = {};
      for (const [rawKey, value] of Object.entries(headers || {})) {
        const key = String(rawKey).toLowerCase();
        if (['host', 'connection', 'content-length', 'authorization', 'proxy-authorization', 'cookie',
          'x-raytace-sandbox-token', 'x-raytace-fork-id', 'x-raytrace-fork-id', 'x-raytace-sandbox-id'].includes(key)) {
          continue;
        }
        if (value !== undefined) out[key] = value;
      }
      if (mode === 'api') {
        out.authorization = `Bearer ${token}`;
        out.accept = out.accept || 'application/vnd.github+json';
        out['user-agent'] = out['user-agent'] || 'raytrace-cli';
        out['x-github-api-version'] = out['x-github-api-version'] || '2022-11-28';
      } else {
        const basic = Buffer.from(`x-access-token:${token}`, 'utf8').toString('base64');
        out.authorization = `Basic ${basic}`;
        out['user-agent'] = out['user-agent'] || 'git/raytrace-relay';
      }
      return out;
    },

    /** Returns headers with all credentials and secrets replaced by `[REDACTED]`. */
    redactHeaders(headers = {}) {
      return defaultRedactHeaders(headers, [...observedSecrets]);
    },

    /** Sanitizes text (error messages, reasons, logs) so no token can leak. */
    redactText(text) {
      return redactSecretText(text, [...observedSecrets]);
    },

    /** Records a zero-secret external-access event into the evidence store. */
    recordEvidence(store, event = {}) {
      if (!store || typeof store.recordExternalAccess !== 'function') return null;
      const secrets = [...observedSecrets];
      const cleanEvent = {
        sandboxId: event.sandboxId ?? null,
        sessionId: event.sessionId ?? null,
        service: 'github',
        operation: String(event.operation || 'unknown'),
        repo: event.repo ? redactSecretText(String(event.repo), secrets) : null,
        refs: Array.isArray(event.refs) ? event.refs.map((r) => redactSecretText(String(r), secrets)) : [],
        allowed: Boolean(event.allowed),
        reason: event.reason ? redactSecretText(String(event.reason), secrets) : null,
        prUrl: event.prUrl ? redactSecretText(String(event.prUrl), secrets) : null,
        httpStatus: Number.isInteger(event.httpStatus) ? event.httpStatus : null,
        timestamp: event.timestamp || new Date().toISOString(),
        occurredAtMs: Number.isFinite(event.occurredAtMs) ? event.occurredAtMs : undefined,
      };
      return store.recordExternalAccess(cleanEvent);
    },
  };

  return validateConnector(connector);
}
