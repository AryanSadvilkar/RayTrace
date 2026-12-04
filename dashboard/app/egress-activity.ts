export type EgressPolicyOutcome = {
  mode: 'enforce' | 'audit';
  action: 'allow' | 'deny';
  would_block: boolean;
  audit_only: boolean;
  matched_rule?: Record<string, unknown> | null;
  reason?: string | null;
};

export type NetworkFactLike = {
  id: string;
  ip: string;
  port: number;
  host: string | null;
  effect: 'connect' | 'listen';
  count: number;
  outcomes: Record<string, number>;
  policy?: EgressPolicyOutcome | null;
  basis?: { syscall?: string | null; note?: string } | null;
};

export type NetworkPolicyPresentation = {
  status: 'enforced_block' | 'audit_would_block' | 'allowed';
  badge: string | null;
  tone: 'fail' | 'warn' | null;
  ruleSummary: string | null;
  reason: string | null;
};

export function formatMatchedRule(rule: Record<string, unknown> | null | undefined): string | null {
  if (!rule || typeof rule !== 'object') return null;
  const parts: string[] = [];
  if (typeof rule.action === 'string') parts.push(rule.action);
  if (typeof rule.domain === 'string') parts.push(`domain:${rule.domain}`);
  if (typeof rule.ip === 'string') parts.push(`ip:${rule.ip}`);
  if (typeof rule.cidr === 'string') parts.push(`cidr:${rule.cidr}`);
  if (typeof rule.port === 'number') parts.push(`port:${rule.port}`);
  else if (Array.isArray(rule.port) && rule.port.length) parts.push(`port:${rule.port.join(',')}`);
  return parts.length ? parts.join(' ') : null;
}

export function networkPolicyPresentation(
  fact: Pick<NetworkFactLike, 'outcomes' | 'policy'>,
): NetworkPolicyPresentation {
  const policy = fact.policy ?? null;
  const ruleSummary = formatMatchedRule(policy?.matched_rule);
  const reason = policy?.reason ?? null;
  const connectedWithoutRefusal = Boolean(fact.outcomes?.connected) && !fact.outcomes?.refused_by_policy;
  const enforcedBlock = Boolean(fact.outcomes?.refused_by_policy)
    || (!connectedWithoutRefusal && Boolean(policy && policy.would_block && !policy.audit_only));
  if (enforcedBlock) {
    return {
      status: 'enforced_block',
      badge: 'blocked · enforced',
      tone: 'fail',
      ruleSummary,
      reason,
    };
  }
  const auditWouldBlock = Boolean(policy && policy.would_block && policy.audit_only);
  if (auditWouldBlock) {
    return {
      status: 'audit_would_block',
      badge: 'would block · audit',
      tone: 'warn',
      ruleSummary,
      reason,
    };
  }
  return {
    status: 'allowed',
    badge: null,
    tone: null,
    ruleSummary,
    reason,
  };
}

export function formatNetworkDestination(
  fact: Pick<NetworkFactLike, 'host' | 'ip' | 'port' | 'basis'>,
): string {
  if ((fact.basis?.syscall === 'dns_lookup' || !fact.ip) && fact.host) {
    return `${fact.host} (DNS)`;
  }
  return `${fact.host ?? fact.ip}:${fact.port}`;
}

export function networkChipForFact(
  fact: NetworkFactLike,
  outcomeWords: Record<string, [string, string]>,
  timesFn: (count: number) => string,
): { key: string; text: string; title: string; fail?: boolean; warn?: boolean } {
  const presentation = networkPolicyPresentation(fact);
  const dest = formatNetworkDestination(fact);
  const outcomesTitle = Object.entries(fact.outcomes)
    .map(([name, count]) => `${outcomeWords[name]?.[0] ?? name}${timesFn(count)}`)
    .join(', ');
  const titleLines = [
    outcomesTitle,
    presentation.reason,
    presentation.ruleSummary ? `Rule: ${presentation.ruleSummary}` : null,
  ].filter(Boolean);
  const title = titleLines.join('\n');

  if (presentation.status === 'enforced_block') {
    return {
      key: fact.id,
      fail: true,
      text: `blocked ${dest} (enforced)${timesFn(fact.count)}`,
      title,
    };
  }
  if (presentation.status === 'audit_would_block') {
    return {
      key: fact.id,
      warn: true,
      text: `would block ${dest} (audit)${timesFn(fact.count)}`,
      title,
    };
  }
  return {
    key: fact.id,
    fail: false,
    text: `${fact.effect === 'listen' ? 'listens on ' : '→ '}${dest}${timesFn(fact.count)}`,
    title,
  };
}

export function countBlockedNetworkFacts(network: NetworkFactLike[]): { enforced: number; audit: number } {
  let enforced = 0;
  let audit = 0;
  for (const fact of network) {
    const { status } = networkPolicyPresentation(fact);
    if (status === 'enforced_block') enforced += 1;
    else if (status === 'audit_would_block') audit += 1;
  }
  return { enforced, audit };
}
