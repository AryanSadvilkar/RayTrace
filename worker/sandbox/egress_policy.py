"""Egress firewall policy parser, validator, and evaluation engine.

Defines the `.raytrace/egress.yaml` schema and evaluates outbound sandbox
connections against ordered allow/deny rules while keeping the VM's
private/reserved ranges (`network.REJECTED`) unconditionally protected.

Python stdlib only by default (with optional PyYAML support when installed).
"""
from dataclasses import dataclass
import ipaddress
import json
import os
from pathlib import Path
import re
import sys
from typing import Any

try:
    import yaml as _pyyaml
except ImportError:
    _pyyaml = None

try:
    from . import network
except ImportError:
    import network


VALID_MODES = frozenset({'enforce', 'audit'})
VALID_ACTIONS = frozenset({'allow', 'deny'})
TOP_LEVEL_KEYS = frozenset({'mode', 'default', 'rules'})
RULE_KEYS = frozenset({'action', 'domain', 'ip', 'cidr', 'port'})
REJECTED_NETWORKS = tuple(ipaddress.ip_network(block, strict=False) for block in network.REJECTED)

_INT_RE = re.compile(r'^[+-]?(?:0|[1-9][0-9]*)$')
_DOMAIN_LABEL_RE = re.compile(r'^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$')
_FORBIDDEN_PLAIN_PREFIXES = ('*', '&', '!', '@', '`', '|', '>')


@dataclass(frozen=True)
class PolicyRule:
    """Validated egress firewall rule."""

    action: str
    domain: str | None = None
    network: ipaddress.IPv4Network | ipaddress.IPv6Network | None = None
    ports: tuple[int, ...] | None = None
    ip_spec: str | None = None
    cidr_spec: str | None = None

    def to_dict(self) -> dict[str, Any]:
        """Return a JSON/dict representation of the normalized rule."""
        data: dict[str, Any] = {'action': self.action}
        if self.domain is not None:
            data['domain'] = self.domain
        if self.ip_spec is not None:
            data['ip'] = self.ip_spec
        if self.cidr_spec is not None:
            data['cidr'] = self.cidr_spec
        if self.ports is not None:
            data['port'] = self.ports[0] if len(self.ports) == 1 else list(self.ports)
        return data

    def matches(
        self,
        host: str | None,
        addr: ipaddress.IPv4Address | ipaddress.IPv6Address | None,
        port: int | None,
    ) -> bool:
        """Return True when every constraint in this rule matches the target."""
        if self.domain is not None:
            if not host or not _domain_matches(self.domain, host):
                return False
        if self.network is not None:
            if addr is None or not _ip_in_network(addr, self.network):
                return False
        if self.ports is not None:
            if port is None or port not in self.ports:
                return False
        return True


@dataclass(frozen=True)
class PolicyDecision:
    """Result of evaluating a connection against an EgressPolicy."""

    allowed: bool
    action: str
    would_block: bool
    audit_only: bool
    matched_rule: dict[str, Any] | None
    reason: str


class EgressPolicy:
    """Compiled egress firewall policy with ordered rules and default action."""

    def __init__(
        self,
        *,
        mode: str = 'enforce',
        default: str = 'deny',
        rules: list[PolicyRule] | tuple[PolicyRule, ...] = (),
    ) -> None:
        if mode not in VALID_MODES:
            raise ValueError(f"Invalid mode {mode!r}: expected 'enforce' or 'audit'")
        if default not in VALID_ACTIONS:
            raise ValueError(f"Invalid default {default!r}: expected 'allow' or 'deny'")
        self.mode = mode
        self.default = default
        self.rules: tuple[PolicyRule, ...] = tuple(rules)

    def evaluate(
        self,
        host: str | None = None,
        ip: str | None = None,
        port: int | None = None,
        dns_cache: dict[str, str] | None = None,
    ) -> PolicyDecision:
        """Evaluate an outbound connection target against the policy.

        Rules are evaluated top-to-bottom (first match wins) and fall back to
        `self.default`. Private/reserved ranges in `network.REJECTED` are
        always denied regardless of rules, default policy, or audit mode.
        """
        addr = _parse_eval_ip(ip)
        validated_port = _validate_eval_port(port)
        resolved_host = _resolve_eval_host(host, ip, dns_cache)

        if addr is not None:
            rejected_block = _find_rejected_block(addr)
            if rejected_block is not None:
                return PolicyDecision(
                    allowed=False,
                    action='deny',
                    would_block=True,
                    audit_only=False,
                    matched_rule=None,
                    reason=f'IP {addr} is in protected private/reserved range {rejected_block}',
                )

        for idx, rule in enumerate(self.rules, start=1):
            if rule.matches(resolved_host, addr, validated_port):
                matched = rule.to_dict()
                if rule.action == 'allow':
                    return PolicyDecision(
                        allowed=True,
                        action='allow',
                        would_block=False,
                        audit_only=False,
                        matched_rule=matched,
                        reason=f'Allowed by rule #{idx}',
                    )
                audit_only = self.mode == 'audit'
                return PolicyDecision(
                    allowed=audit_only,
                    action='deny',
                    would_block=True,
                    audit_only=audit_only,
                    matched_rule=matched,
                    reason=f'Denied by rule #{idx}' + (' (audit mode)' if audit_only else ''),
                )

        would_block = self.default == 'deny'
        audit_only = self.mode == 'audit' and would_block
        allowed = (self.default == 'allow') or audit_only
        reason = f'Default policy ({self.default})' + (' (audit mode)' if audit_only else '')
        return PolicyDecision(
            allowed=allowed,
            action=self.default,
            would_block=would_block,
            audit_only=audit_only,
            matched_rule=None,
            reason=reason,
        )

    def evaluate_dns(self, host: str | None) -> PolicyDecision:
        """Evaluate whether a DNS lookup for `host` is permitted.

        Domain allow rules match regardless of `port` (DNS precedes the TCP/UDP
        connection). Port-specific deny rules are deferred to connection time
        so other allowed ports on the same domain remain resolvable.
        """
        resolved_host = _resolve_eval_host(host, None, None)
        if resolved_host:
            for idx, rule in enumerate(self.rules, start=1):
                if rule.domain is None:
                    continue
                if not _domain_matches(rule.domain, resolved_host):
                    continue
                if rule.action == 'deny' and rule.ports is not None:
                    continue
                matched = rule.to_dict()
                if rule.action == 'allow':
                    return PolicyDecision(
                        allowed=True,
                        action='allow',
                        would_block=False,
                        audit_only=False,
                        matched_rule=matched,
                        reason=f'Allowed by rule #{idx}',
                    )
                audit_only = self.mode == 'audit'
                return PolicyDecision(
                    allowed=audit_only,
                    action='deny',
                    would_block=True,
                    audit_only=audit_only,
                    matched_rule=matched,
                    reason=f'Denied by rule #{idx}' + (' (audit mode)' if audit_only else ''),
                )

        would_block = self.default == 'deny'
        audit_only = self.mode == 'audit' and would_block
        allowed = (self.default == 'allow') or audit_only
        reason = f'Default policy ({self.default})' + (' (audit mode)' if audit_only else '')
        return PolicyDecision(
            allowed=allowed,
            action=self.default,
            would_block=would_block,
            audit_only=audit_only,
            matched_rule=None,
            reason=reason,
        )

    def resolved_ip_port_rules(
        self,
        host: str,
        ip: str,
    ) -> tuple[bool, tuple[int, ...] | None, tuple[int, ...] | None]:
        """Return `(allowed, allow_ports, deny_ports)` for a resolved `(host, ip)`.

        - `allow_ports is None`: all ports not in `deny_ports` are allowed.
        - `allow_ports` is a tuple of ints: only those specific ports are allowed.
        - `deny_ports is None`: all ports not in `allow_ports` are denied (explicit
          catch-all `REJECT` needed because `default == 'allow'` or a lower-priority
          static `allow` rule matches `ip`).
        - `deny_ports` is a tuple of ints: those specific ports are denied before
          any broader allow or catch-all rule.
        """
        addr = _parse_eval_ip(ip)
        resolved_host = _resolve_eval_host(host, None, None)
        if addr is None or _find_rejected_block(addr) is not None or not resolved_host:
            return False, (), ()

        allowed_ports: set[int] = set()
        denied_ports: set[int] = set()
        catchall: str | None = None
        catchall_idx: int | None = None
        for idx, rule in enumerate(self.rules):
            if rule.domain is not None and not _domain_matches(rule.domain, resolved_host):
                continue
            if rule.network is not None and not _ip_in_network(addr, rule.network):
                continue
            if rule.ports is None:
                catchall = rule.action
                catchall_idx = idx
                break
            if rule.action == 'deny':
                for port in rule.ports:
                    if port not in allowed_ports:
                        denied_ports.add(port)
            else:
                for port in rule.ports:
                    if port not in denied_ports:
                        allowed_ports.add(port)

        if catchall is None:
            catchall = self.default

        if catchall == 'allow':
            return True, None, tuple(sorted(denied_ports))

        later_rules = self.rules[catchall_idx + 1:] if catchall_idx is not None else ()
        needs_explicit_deny = self.default == 'allow' or any(
            r.action == 'allow' and r.domain is None and (r.network is None or _ip_in_network(addr, r.network))
            for r in later_rules
        )
        deny_result: tuple[int, ...] | None = None if needs_explicit_deny else tuple(sorted(denied_ports))
        return bool(allowed_ports), tuple(sorted(allowed_ports)), deny_result

    def allowed_ports_for_resolved_ip(self, host: str, ip: str) -> tuple[bool, tuple[int, ...] | None]:
        """Return `(allowed, ports)` for an IP resolved from an allowed DNS lookup.

        `ports is None` means all ports are permitted for this IP; a tuple of
        ints restricts iptables dynamic allow entries to those ports.
        When specific ports are denied under an all-ports allow rule or
        `default: allow`, callers should use `resolved_ip_port_rules()` so both
        denied and allowed ports are enforced; this helper returns `(False, ())`
        rather than an ambiguous `(True, ())` or an unsafe `(True, None)`.
        """
        allowed, allow_ports, deny_ports = self.resolved_ip_port_rules(host, ip)
        if not allowed:
            return False, ()
        if allow_ports is None:
            if deny_ports:
                return False, ()
            return True, None
        return True, allow_ports

    def to_dict(self) -> dict[str, Any]:
        """Serialize the normalized policy as a JSON-friendly dictionary."""
        return {
            'mode': self.mode,
            'default': self.default,
            'rules': [rule.to_dict() for rule in self.rules],
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> 'EgressPolicy':
        """Validate and build an `EgressPolicy` from a decoded mapping."""
        return parse_egress_policy_dict(data)


def audit_connections(
    connections: list[dict[str, Any]],
    policy: EgressPolicy,
    dns_cache: dict[str, str] | None = None,
) -> list[dict[str, Any]]:
    """Compare recorded connections against `policy` and return all violations."""
    violations: list[dict[str, Any]] = []
    for conn in connections:
        ip = conn.get('ip')
        host = conn.get('host')
        port = conn.get('port')
        decision = policy.evaluate(host=host, ip=ip, port=port, dns_cache=dns_cache)
        if decision.would_block:
            resolved_host = _resolve_eval_host(host, ip, dns_cache)
            violations.append({
                **conn,
                'host': resolved_host,
                'action': decision.action,
                'allowed': decision.allowed,
                'would_block': decision.would_block,
                'audit_only': decision.audit_only,
                'matched_rule': decision.matched_rule,
                'reason': decision.reason,
                'decision': decision,
            })
    return violations


def parse_egress_policy_dict(data: Any) -> EgressPolicy:
    """Validate a pre-parsed policy mapping into an EgressPolicy."""
    if data is None:
        data = {}
    if not isinstance(data, dict):
        raise ValueError(f'Policy root must be a YAML mapping, got {type(data).__name__}')

    unknown_top = set(data.keys()) - TOP_LEVEL_KEYS
    if unknown_top:
        raise ValueError(f'Unknown top-level policy key(s): {", ".join(sorted(unknown_top))}')

    mode = data.get('mode', 'enforce') if 'mode' in data else 'enforce'
    if not isinstance(mode, str) or mode not in VALID_MODES:
        raise ValueError(f"Invalid mode {mode!r}: expected 'enforce' or 'audit'")

    default = data.get('default', 'deny') if 'default' in data else 'deny'
    if not isinstance(default, str) or default not in VALID_ACTIONS:
        raise ValueError(f"Invalid default {default!r}: expected 'allow' or 'deny'")

    raw_rules = data.get('rules', []) if 'rules' in data else []
    if raw_rules is None:
        raw_rules = []
    if not isinstance(raw_rules, list):
        raise ValueError(f"'rules' must be a list of rule mappings, got {type(raw_rules).__name__}")

    rules = [_validate_rule(raw_rule, idx) for idx, raw_rule in enumerate(raw_rules, start=1)]
    return EgressPolicy(mode=mode, default=default, rules=rules)


def parse_egress_policy(raw_yaml: str) -> EgressPolicy:
    """Parse and validate a `.raytrace/egress.yaml` string into an EgressPolicy."""
    if not isinstance(raw_yaml, str):
        raise ValueError('Policy YAML must be a string')
    return parse_egress_policy_dict(_load_yaml(raw_yaml))


def load_egress_policy(path: str | os.PathLike[str]) -> EgressPolicy:
    """Read a `.raytrace/egress.yaml` file from disk and parse/validate it."""
    raw_yaml = Path(path).read_text(encoding='utf-8')
    return parse_egress_policy(raw_yaml)


# ---------------------------------------------------------------------------
# Validation helpers
# ---------------------------------------------------------------------------


def _validate_rule(raw_rule: Any, index: int) -> PolicyRule:
    if not isinstance(raw_rule, dict):
        raise ValueError(f'Rule #{index} must be a mapping, got {type(raw_rule).__name__}')
    if not raw_rule:
        raise ValueError(f'Rule #{index} cannot be empty')

    unknown_keys = set(raw_rule.keys()) - RULE_KEYS
    if unknown_keys:
        raise ValueError(f'Rule #{index} has unknown key(s): {", ".join(sorted(unknown_keys))}')

    if 'action' not in raw_rule:
        raise ValueError(f"Rule #{index} is missing required 'action' field")
    action = raw_rule['action']
    if not isinstance(action, str) or action not in VALID_ACTIONS:
        raise ValueError(f"Rule #{index} has invalid action {action!r}: expected 'allow' or 'deny'")

    has_domain = 'domain' in raw_rule and raw_rule['domain'] is not None
    has_ip = 'ip' in raw_rule and raw_rule['ip'] is not None
    has_cidr = 'cidr' in raw_rule and raw_rule['cidr'] is not None

    if 'domain' in raw_rule and raw_rule['domain'] is None:
        raise ValueError(f"Rule #{index} has null 'domain'")
    if 'ip' in raw_rule and raw_rule['ip'] is None:
        raise ValueError(f"Rule #{index} has null 'ip'")
    if 'cidr' in raw_rule and raw_rule['cidr'] is None:
        raise ValueError(f"Rule #{index} has null 'cidr'")

    if has_ip and has_cidr:
        raise ValueError(f"Rule #{index} cannot specify both 'ip' and 'cidr'")
    if not has_domain and not has_ip and not has_cidr:
        raise ValueError(f"Rule #{index} must specify at least one of 'domain', 'ip', or 'cidr'")

    domain = _validate_domain(raw_rule['domain'], index) if has_domain else None

    net = None
    ip_spec = None
    cidr_spec = None
    if has_ip:
        net = _validate_ip(raw_rule['ip'], index)
        ip_spec = str(net.network_address)
    elif has_cidr:
        net = _validate_network(raw_rule['cidr'], index, 'cidr')
        cidr_spec = str(net)

    ports = _validate_ports(raw_rule['port'], index) if 'port' in raw_rule else None

    return PolicyRule(
        action=action,
        domain=domain,
        network=net,
        ports=ports,
        ip_spec=ip_spec,
        cidr_spec=cidr_spec,
    )


def _validate_domain(raw_domain: Any, index: int) -> str:
    if not isinstance(raw_domain, str):
        raise ValueError(f"Rule #{index} 'domain' must be a string, got {type(raw_domain).__name__}")
    normalized = raw_domain.strip().rstrip('.').lower()
    if not normalized:
        raise ValueError(f"Rule #{index} 'domain' cannot be empty")
    if any(ch.isspace() for ch in normalized) or '://' in normalized or '/' in normalized or ':' in normalized:
        raise ValueError(f"Rule #{index} has invalid domain {raw_domain!r}")

    if normalized.startswith('*.'):
        check_part = normalized[2:]
        if not check_part or '*' in check_part:
            raise ValueError(f"Rule #{index} has invalid wildcard domain {raw_domain!r}")
    elif '*' in normalized:
        raise ValueError(f"Rule #{index} has invalid wildcard domain {raw_domain!r}: wildcards must use '*.domain' format")
    else:
        check_part = normalized

    labels = check_part.split('.')
    if any(not _DOMAIN_LABEL_RE.match(label) for label in labels):
        raise ValueError(f"Rule #{index} has invalid domain {raw_domain!r}")
    return normalized


def _validate_ip(raw_value: Any, index: int) -> ipaddress.IPv4Network | ipaddress.IPv6Network:
    if not isinstance(raw_value, str):
        raise ValueError(f"Rule #{index} 'ip' must be a string, got {type(raw_value).__name__}")
    text = raw_value.strip()
    if not text:
        raise ValueError(f"Rule #{index} 'ip' cannot be empty")
    try:
        addr = ipaddress.ip_address(text)
    except ValueError as err:
        raise ValueError(f"Rule #{index} has invalid ip {raw_value!r}: {err}") from err
    return ipaddress.ip_network(f'{addr}/{addr.max_prefixlen}', strict=True)


def _validate_network(raw_value: Any, index: int, field: str) -> ipaddress.IPv4Network | ipaddress.IPv6Network:
    if not isinstance(raw_value, str):
        raise ValueError(f"Rule #{index} '{field}' must be a string, got {type(raw_value).__name__}")
    text = raw_value.strip()
    if not text:
        raise ValueError(f"Rule #{index} '{field}' cannot be empty")
    try:
        return ipaddress.ip_network(text, strict=False)
    except ValueError as err:
        raise ValueError(f"Rule #{index} has invalid {field} {raw_value!r}: {err}") from err


def _validate_ports(raw_port: Any, index: int) -> tuple[int, ...]:
    if isinstance(raw_port, list):
        if not raw_port:
            raise ValueError(f"Rule #{index} 'port' list cannot be empty")
        return tuple(_validate_single_port(item, index) for item in raw_port)
    return (_validate_single_port(raw_port, index),)


def _validate_single_port(value: Any, index: int) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        raise ValueError(f"Rule #{index} has invalid port {value!r}: expected integer in 1..65535")
    if value < 1 or value > 65535:
        raise ValueError(f"Rule #{index} port {value} out of range (must be 1..65535)")
    return value


# ---------------------------------------------------------------------------
# Evaluation helpers
# ---------------------------------------------------------------------------


def _parse_eval_ip(ip: str | None) -> ipaddress.IPv4Address | ipaddress.IPv6Address | None:
    if ip is None:
        return None
    if not isinstance(ip, str) or not ip.strip():
        raise ValueError(f'Invalid IP address {ip!r}')
    return ipaddress.ip_address(ip.strip())


def _validate_eval_port(port: int | None) -> int | None:
    if port is None:
        return None
    if isinstance(port, bool) or not isinstance(port, int) or port < 1 or port > 65535:
        raise ValueError(f'Invalid port {port!r}: expected integer in 1..65535')
    return port


def _resolve_eval_host(
    host: str | None,
    ip: str | None,
    dns_cache: dict[str, str] | None,
) -> str | None:
    candidate = host if (isinstance(host, str) and host.strip()) else None
    if candidate is None and ip is not None and dns_cache:
        cached = dns_cache.get(ip) or dns_cache.get(ip.strip())
        if isinstance(cached, str) and cached.strip():
            candidate = cached
    if candidate is None:
        return None
    return candidate.strip().rstrip('.').lower()


REJECTED_V6_NETWORKS = (
    ipaddress.ip_network('::/128'),
    ipaddress.ip_network('::1/128'),
    ipaddress.ip_network('fc00::/7'),
    ipaddress.ip_network('fe80::/10'),
    ipaddress.ip_network('ff00::/8'),
)


def _find_rejected_block(
    addr: ipaddress.IPv4Address | ipaddress.IPv6Address,
) -> ipaddress.IPv4Network | ipaddress.IPv6Network | None:
    if addr.version == 6:
        if addr.ipv4_mapped is not None:
            addr = addr.ipv4_mapped
        else:
            for v6_block in REJECTED_V6_NETWORKS:
                if addr in v6_block:
                    return v6_block

            return None
    for block in REJECTED_NETWORKS:
        if addr in block:
            return block
    return None


def _ip_in_network(
    addr: ipaddress.IPv4Address | ipaddress.IPv6Address,
    net: ipaddress.IPv4Network | ipaddress.IPv6Network,
) -> bool:
    if addr.version == net.version:
        return addr in net
    if addr.version == 6 and net.version == 4 and addr.ipv4_mapped is not None:
        return addr.ipv4_mapped in net
    return False


def _domain_matches(pattern: str, host: str) -> bool:
    if pattern.startswith('*.'):
        suffix = pattern[1:]  # '.github.com'
        return host.endswith(suffix) and len(host) > len(suffix)
    return host == pattern


# ---------------------------------------------------------------------------
# Zero-dependency YAML subset parser (with optional PyYAML fast path)
# ---------------------------------------------------------------------------


def _load_yaml(raw_yaml: str) -> Any:
    if _pyyaml is not None:
        class _UniqueKeySafeLoader(_pyyaml.SafeLoader):
            pass

        def _construct_mapping(loader, node, deep=False):
            mapping = {}
            for key_node, value_node in node.value:
                key = loader.construct_object(key_node, deep=deep)
                if key in mapping:
                    line = getattr(key_node.start_mark, 'line', 0) + 1
                    raise ValueError(f'Malformed YAML at line {line}: duplicate key {key!r}')
                mapping[key] = loader.construct_object(value_node, deep=deep)
            return mapping

        _UniqueKeySafeLoader.add_constructor(
            _pyyaml.resolver.BaseResolver.DEFAULT_MAPPING_TAG,
            _construct_mapping,
        )
        try:
            return _pyyaml.load(raw_yaml, Loader=_UniqueKeySafeLoader)
        except _pyyaml.YAMLError as err:
            raise ValueError(f'Malformed YAML: {err}') from err
    return _parse_yaml_subset(raw_yaml)


def _parse_yaml_subset(raw_yaml: str) -> Any:
    """Parse the YAML subset used by `.raytrace/egress.yaml` using Python stdlib."""
    logical_lines = _preprocess_yaml_lines(raw_yaml)
    if not logical_lines:
        return {}
    value, next_idx = _parse_block(logical_lines, 0)
    if next_idx != len(logical_lines):
        line_no, _, text = logical_lines[next_idx]
        raise ValueError(f'Malformed YAML at line {line_no}: unexpected content {text!r}')
    return value


def _preprocess_yaml_lines(raw_yaml: str) -> list[tuple[int, int, str]]:
    """Strip comments, validate indentation, and join multi-line flow constructs."""
    raw_lines = raw_yaml.splitlines()
    entries: list[tuple[int, int, str]] = []
    seen_content = False

    i = 0
    while i < len(raw_lines):
        line_no = i + 1
        line = raw_lines[i]
        stripped_leading = line.lstrip(' \t')
        leading = line[:len(line) - len(stripped_leading)]
        if '\t' in leading:
            raise ValueError(f'Malformed YAML at line {line_no}: tabs are not allowed in indentation')

        indent = len(leading)
        content = _strip_yaml_comment(stripped_leading, line_no).rstrip()
        if not content:
            i += 1
            continue

        if indent == 0 and content == '---' and not seen_content:
            i += 1
            continue
        if indent == 0 and content == '...':
            break

        seen_content = True
        balance = _flow_balance(content, line_no)
        if balance < 0:
            raise ValueError(f'Malformed YAML at line {line_no}: unexpected closing bracket')

        while balance > 0:
            i += 1
            if i >= len(raw_lines):
                raise ValueError(f'Malformed YAML at line {line_no}: unclosed flow collection')
            cont_line_no = i + 1
            cont_line = raw_lines[i]
            cont_stripped = cont_line.lstrip(' \t')
            if '\t' in cont_line[:len(cont_line) - len(cont_stripped)]:
                raise ValueError(f'Malformed YAML at line {cont_line_no}: tabs are not allowed in indentation')
            cont_content = _strip_yaml_comment(cont_stripped, cont_line_no).strip()
            if cont_content:
                content = f'{content} {cont_content}'
                balance = _flow_balance(content, line_no)
                if balance < 0:
                    raise ValueError(f'Malformed YAML at line {cont_line_no}: unexpected closing bracket')

        entries.append((line_no, indent, content))
        i += 1

    return entries


def _strip_yaml_comment(text: str, line_no: int) -> str:
    in_single = False
    in_double = False
    escaped = False
    idx = 0
    while idx < len(text):
        ch = text[idx]
        if in_double:
            if escaped:
                escaped = False
            elif ch == '\\':
                escaped = True
            elif ch == '"':
                in_double = False
        elif in_single:
            if ch == "'":
                if idx + 1 < len(text) and text[idx + 1] == "'":
                    idx += 2
                    continue
                in_single = False
        else:
            if ch == '"':
                in_double = True
            elif ch == "'":
                in_single = True
            elif ch == '#' and (idx == 0 or text[idx - 1].isspace()):
                return text[:idx]
        idx += 1

    if in_single or in_double:
        raise ValueError(f'Malformed YAML at line {line_no}: unterminated quoted string')
    return text


def _flow_balance(text: str, line_no: int) -> int:
    depth = 0
    in_single = False
    in_double = False
    escaped = False
    idx = 0
    while idx < len(text):
        ch = text[idx]
        if in_double:
            if escaped:
                escaped = False
            elif ch == '\\':
                escaped = True
            elif ch == '"':
                in_double = False
        elif in_single:
            if ch == "'":
                if idx + 1 < len(text) and text[idx + 1] == "'":
                    idx += 2
                    continue
                in_single = False
        else:
            if ch == '"':
                in_double = True
            elif ch == "'":
                in_single = True
            elif ch in ('[', '{'):
                depth += 1
            elif ch in (']', '}'):
                depth -= 1
                if depth < 0:
                    return -1
        idx += 1
    if in_single or in_double:
        raise ValueError(f'Malformed YAML at line {line_no}: unterminated quoted string')
    return depth


def _is_seq_item(text: str) -> bool:
    return text == '-' or text.startswith('- ')


def _find_mapping_colon(text: str) -> int | None:
    in_single = False
    in_double = False
    escaped = False
    depth = 0
    idx = 0
    while idx < len(text):
        ch = text[idx]
        if in_double:
            if escaped:
                escaped = False
            elif ch == '\\':
                escaped = True
            elif ch == '"':
                in_double = False
        elif in_single:
            if ch == "'":
                if idx + 1 < len(text) and text[idx + 1] == "'":
                    idx += 2
                    continue
                in_single = False
        else:
            if ch == '"':
                in_double = True
            elif ch == "'":
                in_single = True
            elif ch in ('[', '{'):
                depth += 1
            elif ch in (']', '}'):
                depth = max(0, depth - 1)
            elif ch == ':' and depth == 0:
                if idx + 1 == len(text) or text[idx + 1].isspace():
                    return idx
        idx += 1
    return None


def _parse_block(lines: list[tuple[int, int, str]], idx: int) -> tuple[Any, int]:
    line_no, indent, text = lines[idx]

    if _is_seq_item(text):
        items: list[Any] = []
        seq_indent = indent
        while idx < len(lines):
            cur_line_no, cur_indent, cur_text = lines[idx]
            if cur_indent < seq_indent:
                break
            if cur_indent > seq_indent:
                raise ValueError(f'Malformed YAML at line {cur_line_no}: unexpected indentation')
            if not _is_seq_item(cur_text):
                break

            rest = cur_text[1:].lstrip(' ')
            if not rest:
                idx += 1
                if idx < len(lines) and lines[idx][1] > seq_indent:
                    item, idx = _parse_block(lines, idx)
                else:
                    item = None
                items.append(item)
                continue

            rest_indent = seq_indent + (len(cur_text) - len(rest))
            if _is_seq_item(rest) or _find_mapping_colon(rest) is not None:
                # Re-anchor compact nested sequence/mapping item onto its column.
                synthetic = [(cur_line_no, rest_indent, rest)] + lines[idx + 1:]
                item, consumed = _parse_block(synthetic, 0)
                idx = idx + consumed
                items.append(item)
                continue

            items.append(_parse_inline(rest, cur_line_no))
            idx += 1
            if idx < len(lines) and lines[idx][1] > seq_indent:
                raise ValueError(f'Malformed YAML at line {lines[idx][0]}: unexpected indentation')

        return items, idx

    if _find_mapping_colon(text) is not None:
        mapping: dict[str, Any] = {}
        map_indent = indent
        while idx < len(lines):
            cur_line_no, cur_indent, cur_text = lines[idx]
            if cur_indent < map_indent:
                break
            if cur_indent > map_indent:
                raise ValueError(f'Malformed YAML at line {cur_line_no}: unexpected indentation')
            if _is_seq_item(cur_text):
                raise ValueError(f'Malformed YAML at line {cur_line_no}: unexpected sequence item inside mapping')

            colon_pos = _find_mapping_colon(cur_text)
            if colon_pos is None:
                raise ValueError(f'Malformed YAML at line {cur_line_no}: expected key: value mapping')

            raw_key = cur_text[:colon_pos].strip()
            key = _parse_key(raw_key, cur_line_no)
            if key in mapping:
                raise ValueError(f'Malformed YAML at line {cur_line_no}: duplicate key {key!r}')

            rest = cur_text[colon_pos + 1:].strip()
            idx += 1
            if not rest:
                if idx < len(lines) and (
                    lines[idx][1] > map_indent
                    or (lines[idx][1] == map_indent and _is_seq_item(lines[idx][2]))
                ):
                    val, idx = _parse_block(lines, idx)
                else:
                    val = None
            else:
                val = _parse_inline(rest, cur_line_no)
                if idx < len(lines) and lines[idx][1] > map_indent:
                    raise ValueError(f'Malformed YAML at line {lines[idx][0]}: unexpected indentation')

            mapping[key] = val
        return mapping, idx

    val = _parse_inline(text, line_no)
    idx += 1
    if idx < len(lines) and lines[idx][1] > indent:
        raise ValueError(f'Malformed YAML at line {lines[idx][0]}: unexpected indentation')
    return val, idx


def _parse_key(raw_key: str, line_no: int) -> str:
    if not raw_key:
        raise ValueError(f'Malformed YAML at line {line_no}: empty mapping key')
    parsed = _parse_inline(raw_key, line_no)
    if not isinstance(parsed, str) or not parsed:
        raise ValueError(f'Malformed YAML at line {line_no}: mapping key must be a non-empty string')
    return parsed


def _parse_inline(text: str, line_no: int) -> Any:
    s = text.strip()
    if not s:
        return None
    if s[0] == '"':
        val, end = _parse_double_quoted(s, line_no)
        if end != len(s):
            raise ValueError(f'Malformed YAML at line {line_no}: unexpected trailing text after quoted string')
        return val
    if s[0] == "'":
        val, end = _parse_single_quoted(s, line_no)
        if end != len(s):
            raise ValueError(f'Malformed YAML at line {line_no}: unexpected trailing text after quoted string')
        return val
    if s[0] == '[':
        return _parse_flow_seq(s, line_no)
    if s[0] == '{':
        return _parse_flow_map(s, line_no)
    if s[0] in _FORBIDDEN_PLAIN_PREFIXES:
        raise ValueError(f'Malformed YAML at line {line_no}: unexpected indicator {s[0]!r} in unquoted value {s!r}')
    if _flow_balance(s, line_no) != 0:
        raise ValueError(f'Malformed YAML at line {line_no}: unmatched bracket in {s!r}')
    if s in ('null', 'Null', 'NULL', '~'):
        return None
    if s in ('true', 'True', 'TRUE'):
        return True
    if s in ('false', 'False', 'FALSE'):
        return False
    if _INT_RE.match(s):
        return int(s)
    return s


def _parse_double_quoted(s: str, line_no: int) -> tuple[str, int]:
    out: list[str] = []
    idx = 1
    escapes = {
        '"': '"', '\\': '\\', '/': '/', 'b': '\b', 'f': '\f',
        'n': '\n', 'r': '\r', 't': '\t', '0': '\0',
    }
    while idx < len(s):
        ch = s[idx]
        if ch == '"':
            return ''.join(out), idx + 1
        if ch == '\\':
            idx += 1
            if idx >= len(s):
                raise ValueError(f'Malformed YAML at line {line_no}: unterminated escape sequence')
            esc = s[idx]
            if esc in escapes:
                out.append(escapes[esc])
            elif esc == 'x' and idx + 2 < len(s):
                out.append(chr(int(s[idx + 1:idx + 3], 16)))
                idx += 2
            elif esc == 'u' and idx + 4 < len(s):
                out.append(chr(int(s[idx + 1:idx + 5], 16)))
                idx += 4
            else:
                raise ValueError(f'Malformed YAML at line {line_no}: invalid escape \\{esc}')
        else:
            out.append(ch)
        idx += 1
    raise ValueError(f'Malformed YAML at line {line_no}: unterminated double-quoted string')


def _parse_single_quoted(s: str, line_no: int) -> tuple[str, int]:
    out: list[str] = []
    idx = 1
    while idx < len(s):
        ch = s[idx]
        if ch == "'":
            if idx + 1 < len(s) and s[idx + 1] == "'":
                out.append("'")
                idx += 2
                continue
            return ''.join(out), idx + 1
        out.append(ch)
        idx += 1
    raise ValueError(f'Malformed YAML at line {line_no}: unterminated single-quoted string')


def _split_flow_items(inner: str, line_no: int) -> list[str]:
    items: list[str] = []
    start = 0
    depth = 0
    in_single = False
    in_double = False
    escaped = False
    idx = 0
    while idx < len(inner):
        ch = inner[idx]
        if in_double:
            if escaped:
                escaped = False
            elif ch == '\\':
                escaped = True
            elif ch == '"':
                in_double = False
        elif in_single:
            if ch == "'":
                if idx + 1 < len(inner) and inner[idx + 1] == "'":
                    idx += 2
                    continue
                in_single = False
        else:
            if ch == '"':
                in_double = True
            elif ch == "'":
                in_single = True
            elif ch in ('[', '{'):
                depth += 1
            elif ch in (']', '}'):
                depth -= 1
                if depth < 0:
                    raise ValueError(f'Malformed YAML at line {line_no}: unexpected closing bracket')
            elif ch == ',' and depth == 0:
                part = inner[start:idx].strip()
                if not part:
                    raise ValueError(f'Malformed YAML at line {line_no}: empty item in flow collection')
                items.append(part)
                start = idx + 1
        idx += 1

    if in_single or in_double or depth != 0:
        raise ValueError(f'Malformed YAML at line {line_no}: malformed flow collection')
    tail = inner[start:].strip()
    if tail:
        items.append(tail)
    elif items:
        raise ValueError(f'Malformed YAML at line {line_no}: trailing comma in flow collection')
    return items


def _parse_flow_seq(s: str, line_no: int) -> list[Any]:
    if not s.endswith(']'):
        raise ValueError(f'Malformed YAML at line {line_no}: unterminated flow sequence')
    inner = s[1:-1].strip()
    if not inner:
        return []
    return [_parse_inline(part, line_no) for part in _split_flow_items(inner, line_no)]


def _parse_flow_map(s: str, line_no: int) -> dict[str, Any]:
    if not s.endswith('}'):
        raise ValueError(f'Malformed YAML at line {line_no}: unterminated flow mapping')
    inner = s[1:-1].strip()
    if not inner:
        return {}
    result: dict[str, Any] = {}
    for part in _split_flow_items(inner, line_no):
        colon_pos = _find_mapping_colon(part)
        if colon_pos is None:
            raise ValueError(f'Malformed YAML at line {line_no}: expected key: value in flow mapping')
        key = _parse_key(part[:colon_pos].strip(), line_no)
        if key in result:
            raise ValueError(f'Malformed YAML at line {line_no}: duplicate key {key!r}')
        val_text = part[colon_pos + 1:].strip()
        result[key] = _parse_inline(val_text, line_no) if val_text else None
    return result


def _cli(argv: list[str] | None = None) -> int:
    args = sys.argv[1:] if argv is None else argv
    if len(args) == 2 and args[0] == '--validate':
        target = args[1]
        try:
            raw = sys.stdin.read() if target == '-' else Path(target).read_text(encoding='utf-8')
            policy = parse_egress_policy(raw)
        except (OSError, ValueError) as err:
            print(f'Invalid egress policy: {err}', file=sys.stderr)
            return 1
        print(json.dumps(policy.to_dict()))
        return 0
    print('Usage: egress_policy.py --validate <file|->', file=sys.stderr)
    return 2


if __name__ == '__main__':
    raise SystemExit(_cli())
