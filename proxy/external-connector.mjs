/**
 * Extensible external-service connector contract for RayTrace sandboxes.
 *
 * Host-side relays use connectors to validate sandbox requests against policy,
 * inject host credentials only at upstream request time, redact sensitive
 * headers/secrets from logs and errors, and record structured external-access
 * evidence events.
 */

const SECRET_HEADER_NAMES = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-raytace-sandbox-token',
  'x-api-key',
  'x-github-token',
  'x-auth-token',
]);

const TOKEN_PATTERNS = [
  /\bgh[pousr]_[A-Za-z0-9_]{12,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{12,}/g,
  /\b([Bb]earer|[Bb]asic)\s+[A-Za-z0-9._~+/=-]{6,}/g,
  /x-access-token:[^\s@/]+/gi,
];

/** Redacts any secret strings and well-known token patterns from free-form text. */
export function redactSecretText(text, secrets = []) {
  let out = String(text ?? '');
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 4) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  for (const pattern of TOKEN_PATTERNS) {
    out = out.replace(pattern, (match, scheme) => (scheme ? `${scheme} [REDACTED]` : '[REDACTED]'));
  }
  return out;
}

/** Returns a sanitized shallow copy of `headers` with credentials replaced by `[REDACTED]`. */
export function defaultRedactHeaders(headers = {}, secrets = []) {
  const clean = {};
  if (!headers || typeof headers !== 'object') return clean;
  for (const [rawKey, rawValue] of Object.entries(headers)) {
    const key = String(rawKey).toLowerCase();
    if (SECRET_HEADER_NAMES.has(key) || /token|secret|password|authorization|api[-_]?key/i.test(key)) {
      clean[key] = '[REDACTED]';
      continue;
    }
    if (Array.isArray(rawValue)) {
      clean[key] = rawValue.map((item) => redactSecretText(item, secrets));
    } else if (rawValue !== undefined) {
      clean[key] = redactSecretText(String(rawValue), secrets);
    }
  }
  return clean;
}

const REQUIRED_METHODS = ['validateRequest', 'injectAuth', 'redactHeaders', 'recordEvidence'];

/** Validates that `connector` implements the external-service connector contract. */
export function validateConnector(connector) {
  if (!connector || typeof connector !== 'object') {
    throw new TypeError('External connector must be an object.');
  }
  if (typeof connector.id !== 'string' || !connector.id.trim()) {
    throw new TypeError('External connector must define a non-empty string `id`.');
  }
  if (typeof connector.service !== 'string' || !connector.service.trim()) {
    throw new TypeError('External connector must define a non-empty string `service`.');
  }
  for (const method of REQUIRED_METHODS) {
    if (typeof connector[method] !== 'function') {
      throw new TypeError(`External connector "${connector.id}" must implement ${method}().`);
    }
  }
  return connector;
}

/** Registry of validated external-service connectors keyed by `id`. */
export function createConnectorRegistry(initial = []) {
  const connectors = new Map();

  function register(connector) {
    validateConnector(connector);
    connectors.set(connector.id, connector);
    return connector;
  }

  for (const connector of initial) register(connector);

  return {
    register,
    get(id) {
      return connectors.get(id) ?? null;
    },
    list() {
      return [...connectors.values()];
    },
  };
}
