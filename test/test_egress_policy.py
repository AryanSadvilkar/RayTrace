"""Unit tests for the sandbox egress policy parser, validator, and evaluator.

Run via `npm test` (egress-policy.test.mjs), `python3 -B test/test_egress_policy.py`,
or `python3 -B -m unittest test/test_egress_policy.py`.
"""
from contextlib import redirect_stderr, redirect_stdout
import io
from pathlib import Path
import re
import sqlite3
import struct
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / 'worker' / 'sandbox'))
import dns_forwarder  # noqa: E402
import egress_policy  # noqa: E402
import engine  # noqa: E402
from egress_policy import (  # noqa: E402
    EgressPolicy,
    PolicyDecision,
    _parse_yaml_subset,
    audit_connections,
    load_egress_policy,
    parse_egress_policy,
)
import network  # noqa: E402


class ValidPolicyParsingTests(unittest.TestCase):
    def test_defaults_when_fields_omitted_or_empty(self):
        policy = parse_egress_policy('')
        self.assertEqual(policy.mode, 'enforce')
        self.assertEqual(policy.default, 'deny')
        self.assertEqual(policy.rules, ())

        policy_comments = parse_egress_policy('# just a comment\n---\n')
        self.assertEqual((policy_comments.mode, policy_comments.default, policy_comments.rules), ('enforce', 'deny', ()))

    def test_valid_rules_domains_ips_cidrs_and_ports(self):
        raw = """
        # Sandbox egress firewall policy
        mode: audit
        default: allow
        rules:
          - action: allow
            domain: API.OpenAI.COM # mixed case normalized
            port: 443
          - action: allow
            domain: '*.GitHub.COM'
            port: [80, 443]
          - action: deny
            ip: 93.184.216.34
            port:
              - 8080
              - 8443
          - action: deny
            cidr: 198.51.100.0/24
          - action: allow
            ip: 2001:db8::1
          - action: deny
            cidr: 2001:db8:abcd::/48
        """
        policy = parse_egress_policy(raw)
        self.assertEqual(policy.mode, 'audit')
        self.assertEqual(policy.default, 'allow')
        self.assertEqual(len(policy.rules), 6)

        self.assertEqual(policy.rules[0].action, 'allow')
        self.assertEqual(policy.rules[0].domain, 'api.openai.com')
        self.assertEqual(policy.rules[0].ports, (443,))

        self.assertEqual(policy.rules[1].domain, '*.github.com')
        self.assertEqual(policy.rules[1].ports, (80, 443))

        self.assertEqual(str(policy.rules[2].network), '93.184.216.34/32')
        self.assertEqual(policy.rules[2].ports, (8080, 8443))

        self.assertEqual(str(policy.rules[3].network), '198.51.100.0/24')
        self.assertIsNone(policy.rules[3].ports)

        self.assertEqual(str(policy.rules[4].network), '2001:db8::1/128')
        self.assertEqual(str(policy.rules[5].network), '2001:db8:abcd::/48')

    def test_load_egress_policy_from_file(self):
        yaml_text = (
            'mode: enforce\n'
            'default: deny\n'
            'rules:\n'
            '  - action: allow\n'
            '    domain: pypi.org\n'
            '    port: 443\n'
        )
        with tempfile.TemporaryDirectory() as folder:
            policy_path = Path(folder) / 'egress.yaml'
            policy_path.write_text(yaml_text, encoding='utf-8')
            policy = load_egress_policy(policy_path)
            self.assertEqual(policy.mode, 'enforce')
            self.assertEqual(policy.default, 'deny')
            self.assertEqual(len(policy.rules), 1)
            self.assertEqual(policy.rules[0].domain, 'pypi.org')

    def test_cidr_non_strict_host_bits_accepted(self):
        policy = parse_egress_policy('rules:\n  - action: allow\n    cidr: 203.0.113.42/24\n')
        self.assertEqual(str(policy.rules[0].network), '203.0.113.0/24')

    def test_stdlib_yaml_subset_parser_directly(self):
        parsed = _parse_yaml_subset(
            'mode: enforce\n'
            'rules:\n'
            '  - action: allow\n'
            '    domain: "api.anthropic.com"\n'
            '    port: [\n'
            '      80,\n'
            '      443\n'
            '    ]\n'
        )
        self.assertEqual(
            parsed,
            {
                'mode': 'enforce',
                'rules': [
                    {'action': 'allow', 'domain': 'api.anthropic.com', 'port': [80, 443]},
                ],
            },
        )


class InvalidPolicyValidationTests(unittest.TestCase):
    def test_invalid_mode_and_default(self):
        with self.assertRaises(ValueError):
            parse_egress_policy('mode: permissive\n')
        with self.assertRaises(ValueError):
            parse_egress_policy('default: drop\n')
        with self.assertRaises(ValueError):
            parse_egress_policy('mode: true\n')

    def test_invalid_action(self):
        with self.assertRaises(ValueError):
            parse_egress_policy('rules:\n  - action: reject\n    domain: example.com\n')
        with self.assertRaises(ValueError):
            parse_egress_policy('rules:\n  - domain: example.com\n')

    def test_empty_or_targetless_rule(self):
        with self.assertRaises(ValueError):
            parse_egress_policy('rules:\n  - {}\n')
        with self.assertRaises(ValueError):
            parse_egress_policy('rules:\n  - action: allow\n    port: 443\n')
        with self.assertRaises(ValueError):
            parse_egress_policy('rules:\n  - action: allow\n    ip: 1.2.3.4\n    cidr: 1.2.3.0/24\n')

    def test_invalid_ip_and_cidr(self):
        for bad in ('999.999.999.999', 'not-an-ip', '10.0.0.0/33', '2001:db8::/129', '12345'):
            with self.subTest(bad=bad):
                with self.assertRaises(ValueError):
                    parse_egress_policy(f'rules:\n  - action: deny\n    cidr: "{bad}"\n')
        # Numeric scalar in YAML (not a string) must also be rejected as IP/CIDR.
        with self.assertRaises(ValueError):
            parse_egress_policy('rules:\n  - action: deny\n    ip: 123\n')

    def test_invalid_ports(self):
        for bad_port in ('0', '70000', '-1', '[443, 0]', '[80, 65536]', '[]', '"443"', 'true'):
            with self.subTest(bad_port=bad_port):
                with self.assertRaises(ValueError):
                    parse_egress_policy(
                        f'rules:\n  - action: allow\n    domain: example.com\n    port: {bad_port}\n'
                    )

    def test_invalid_domains(self):
        for bad_domain in ('""', '"*github.com"', '"foo.*.com"', '"*"', '"https://example.com"', '"a..b.com"', '123'):
            with self.subTest(bad_domain=bad_domain):
                with self.assertRaises(ValueError):
                    parse_egress_policy(
                        f'rules:\n  - action: allow\n    domain: {bad_domain}\n'
                    )

    def test_unknown_keys_and_non_mapping_root(self):
        with self.assertRaises(ValueError):
            parse_egress_policy('- action: allow\n  domain: example.com\n')
        with self.assertRaises(ValueError):
            parse_egress_policy('unknown_key: 1\n')
        with self.assertRaises(ValueError):
            parse_egress_policy('rules:\n  - action: allow\n    domain: example.com\n    extra: foo\n')

    def test_malformed_yaml(self):
        malformed_cases = [
            'mode: enforce\n\tdefault: deny\n',             # tabs in indentation
            'rules:\n  - action: allow\n    domain: "unclosed\n',
            'rules:\n  - action: allow\n    domain: *.github.com\n',  # unquoted *
            'rules:\n  - action: allow\n    port: [80, 443\n',
            'rules:\n  - action: allow\n  bad_indent: 1\n',
            'mode: enforce\nmode: audit\n',                  # duplicate key
            'rules:\n  - just_a_scalar\n',
        ]
        for raw in malformed_cases:
            with self.subTest(raw=raw):
                with self.assertRaises(ValueError):
                    parse_egress_policy(raw)


class EvaluationAndAuditTests(unittest.TestCase):
    def test_first_match_precedence(self):
        policy = parse_egress_policy("""
        mode: enforce
        default: deny
        rules:
          - action: deny
            domain: evil.github.com
          - action: allow
            domain: "*.github.com"
            port: 443
          - action: allow
            domain: api.github.com
            port: 80
        """)
        d1 = policy.evaluate(host='evil.github.com', port=443)
        self.assertIsInstance(d1, PolicyDecision)
        self.assertFalse(d1.allowed)
        self.assertEqual(d1.action, 'deny')
        self.assertTrue(d1.would_block)
        self.assertFalse(d1.audit_only)
        self.assertEqual(d1.matched_rule, {'action': 'deny', 'domain': 'evil.github.com'})

        d2 = policy.evaluate(host='api.github.com', port=443)
        self.assertTrue(d2.allowed)
        self.assertEqual(d2.matched_rule, {'action': 'allow', 'domain': '*.github.com', 'port': 443})

        # Second rule is port 443 only, so port 80 falls through to third rule.
        d3 = policy.evaluate(host='api.github.com', port=80)
        self.assertTrue(d3.allowed)
        self.assertEqual(d3.matched_rule, {'action': 'allow', 'domain': 'api.github.com', 'port': 80})

    def test_wildcard_matching_boundaries(self):
        policy = parse_egress_policy("""
        default: deny
        rules:
          - action: allow
            domain: "*.github.com"
        """)
        self.assertTrue(policy.evaluate(host='sub.github.com').allowed)
        self.assertTrue(policy.evaluate(host='SUB.GITHUB.COM').allowed)
        self.assertTrue(policy.evaluate(host='a.b.github.com').allowed)
        self.assertFalse(policy.evaluate(host='evilgithub.com').allowed)
        self.assertFalse(policy.evaluate(host='github.com').allowed)
        self.assertFalse(policy.evaluate(host='github.com.evil.org').allowed)

    def test_ip_and_cidr_matching_and_port_filtering(self):
        policy = parse_egress_policy("""
        default: deny
        rules:
          - action: allow
            ip: 93.184.216.34
            port: [80, 443]
          - action: allow
            cidr: 198.51.100.0/24
            port: 443
          - action: allow
            cidr: 2001:db8::/32
        """)
        self.assertTrue(policy.evaluate(ip='93.184.216.34', port=443).allowed)
        self.assertTrue(policy.evaluate(ip='93.184.216.34', port=80).allowed)
        self.assertFalse(policy.evaluate(ip='93.184.216.34', port=22).allowed)
        # Unknown port does not satisfy a port-restricted allow rule.
        self.assertFalse(policy.evaluate(ip='93.184.216.34', port=None).allowed)

        self.assertTrue(policy.evaluate(ip='198.51.100.42', port=443).allowed)
        self.assertFalse(policy.evaluate(ip='198.51.100.42', port=80).allowed)
        self.assertTrue(policy.evaluate(ip='2001:db8::99', port=8443).allowed)

    def test_dns_cache_resolution(self):
        policy = parse_egress_policy("""
        default: deny
        rules:
          - action: allow
            domain: api.openai.com
            port: 443
        """)
        dns_cache = {'104.18.7.192': 'API.OpenAI.com'}
        allowed = policy.evaluate(ip='104.18.7.192', port=443, dns_cache=dns_cache)
        self.assertTrue(allowed.allowed)
        self.assertEqual(allowed.matched_rule, {'action': 'allow', 'domain': 'api.openai.com', 'port': 443})

        # Uncached IP falls back to default deny.
        blocked = policy.evaluate(ip='104.18.7.193', port=443, dns_cache=dns_cache)
        self.assertFalse(blocked.allowed)
        self.assertTrue(blocked.would_block)
        self.assertIsNone(blocked.matched_rule)

    def test_network_rejected_ranges_remain_unconditionally_protected(self):
        policy = parse_egress_policy("""
        mode: audit
        default: allow
        rules:
          - action: allow
            domain: "*.example.com"
          - action: allow
            ip: 169.254.169.254
        """)
        for sample_ip in ('169.254.169.254', '10.0.0.1', '127.0.0.1', '172.16.0.5', '192.168.1.1', '100.64.0.1', '::ffff:169.254.169.254'):
            with self.subTest(ip=sample_ip):
                decision = policy.evaluate(
                    ip=sample_ip,
                    port=80,
                    dns_cache={sample_ip: 'rebinding.example.com'},
                )
                self.assertFalse(decision.allowed)
                self.assertEqual(decision.action, 'deny')
                self.assertTrue(decision.would_block)
                self.assertFalse(decision.audit_only)
                self.assertIsNone(decision.matched_rule)
                self.assertIn('protected', decision.reason.lower())
        self.assertEqual(len(egress_policy.REJECTED_NETWORKS), len(network.REJECTED))

    def test_enforce_vs_audit_mode_behavior(self):
        rules_yaml = """
        mode: {mode}
        default: deny
        rules:
          - action: allow
            domain: api.openai.com
            port: 443
          - action: deny
            domain: blocked.example.com
        """
        enforce_policy = parse_egress_policy(rules_yaml.format(mode='enforce'))
        audit_policy = parse_egress_policy(rules_yaml.format(mode='audit'))

        # Explicit allow behaves identically in both modes.
        for pol in (enforce_policy, audit_policy):
            ok = pol.evaluate(host='api.openai.com', port=443)
            self.assertTrue(ok.allowed)
            self.assertEqual(ok.action, 'allow')
            self.assertFalse(ok.would_block)
            self.assertFalse(ok.audit_only)

        # Explicit deny rule: enforce blocks, audit permits while flagging would_block & audit_only.
        enf_deny = enforce_policy.evaluate(host='blocked.example.com', port=443)
        self.assertFalse(enf_deny.allowed)
        self.assertEqual(enf_deny.action, 'deny')
        self.assertTrue(enf_deny.would_block)
        self.assertFalse(enf_deny.audit_only)

        aud_deny = audit_policy.evaluate(host='blocked.example.com', port=443)
        self.assertTrue(aud_deny.allowed)
        self.assertEqual(aud_deny.action, 'deny')
        self.assertTrue(aud_deny.would_block)
        self.assertTrue(aud_deny.audit_only)

        # Default deny fallback: enforce blocks, audit permits while flagging would_block & audit_only.
        enf_default = enforce_policy.evaluate(host='other.example.com', port=443)
        self.assertFalse(enf_default.allowed)
        self.assertTrue(enf_default.would_block)
        self.assertFalse(enf_default.audit_only)
        self.assertIsNone(enf_default.matched_rule)

        aud_default = audit_policy.evaluate(host='other.example.com', port=443)
        self.assertTrue(aud_default.allowed)
        self.assertEqual(aud_default.action, 'deny')
        self.assertTrue(aud_default.would_block)
        self.assertTrue(aud_default.audit_only)
        self.assertIsNone(aud_default.matched_rule)

    def test_audit_connections_reports_violations(self):
        policy = parse_egress_policy("""
        mode: audit
        default: deny
        rules:
          - action: allow
            domain: api.openai.com
            port: 443
          - action: allow
            cidr: 198.51.100.0/24
            port: 443
        """)
        dns_cache = {
            '104.18.7.192': 'api.openai.com',
            '203.0.113.10': 'evil.example.net',
        }
        connections = [
            {'ip': '104.18.7.192', 'port': 443},
            {'ip': '198.51.100.25', 'port': 443},
            {'ip': '203.0.113.10', 'port': 443},
            {'ip': '93.184.216.34', 'port': 80, 'host': 'example.com'},
            {'ip': '169.254.169.254', 'port': 80},
        ]
        violations = audit_connections(connections, policy, dns_cache=dns_cache)
        self.assertEqual(len(violations), 3)
        self.assertEqual([v['ip'] for v in violations], ['203.0.113.10', '93.184.216.34', '169.254.169.254'])
        self.assertEqual(violations[0]['host'], 'evil.example.net')
        self.assertTrue(violations[0]['would_block'])
        self.assertTrue(violations[0]['audit_only'])
        self.assertEqual(violations[1]['host'], 'example.com')
        self.assertFalse(violations[2]['allowed'])
        self.assertFalse(violations[2]['audit_only'])


def _build_dns_query(name: str, qtype: int = 1, txid: int = 0x1234) -> bytes:
    labels = b''.join(bytes([len(part)]) + part.encode('ascii') for part in name.split('.')) + b'\x00'
    header = struct.pack('>HHHHHH', txid, 0x0100, 1, 0, 0, 0)
    return header + labels + struct.pack('>HH', qtype, 1)


def _build_dns_a_answer(query: bytes, ip: str) -> bytes:
    header = query[:2] + struct.pack('>HHHHH', 0x8180, 1, 1, 0, 0)
    question = query[12:]
    answer = struct.pack('>HHHIH', 0xC00C, 1, 1, 60, 4) + bytes(int(o) for o in ip.split('.'))
    return header + question + answer


class EnforcementAndAuditIntegrationTests(unittest.TestCase):
    def test_evaluate_dns_and_allowed_ports_for_resolved_ip(self):
        policy = parse_egress_policy("""
        mode: enforce
        default: deny
        rules:
          - action: deny
            domain: bad.github.com
          - action: deny
            domain: api.github.com
            port: 80
          - action: allow
            domain: "*.github.com"
            port: [80, 443]
        """)
        self.assertTrue(policy.evaluate_dns('api.github.com').allowed)
        self.assertFalse(policy.evaluate_dns('bad.github.com').allowed)
        self.assertFalse(policy.evaluate_dns('unknown.example.com').allowed)
        self.assertEqual(policy.allowed_ports_for_resolved_ip('api.github.com', '140.82.121.6'), (True, (443,)))
        self.assertEqual(policy.allowed_ports_for_resolved_ip('api.github.com', '169.254.169.254'), (False, ()))

    def test_network_iptables_command_generation_enforce_vs_audit(self):
        sid = 'rtp-' + 'a' * 32
        policy = parse_egress_policy("""
        mode: enforce
        default: deny
        rules:
          - action: allow
            ip: 93.184.216.34
            port: 443
          - action: deny
            cidr: 198.51.100.0/24
        """)
        cmds = network.build_egress_iptables_commands(sid, '172.30.60.3', policy)
        cmd_strs = [' '.join(c) for c, _ in cmds]
        chain = network.egress_chain_name(sid)
        dns_chain = network.egress_dns_chain_name(sid)
        self.assertIn(f'iptables -N {dns_chain}', cmd_strs)
        self.assertIn(f'iptables -N {chain}', cmd_strs)
        self.assertIn(f'iptables -A {chain} -d 93.184.216.34/32 -p tcp --dport 443 -j ACCEPT', cmd_strs)
        self.assertIn(f'iptables -A {chain} -d 198.51.100.0/24 -j REJECT', cmd_strs)
        self.assertIn(f'iptables -A {chain} -j {dns_chain}', cmd_strs)
        self.assertIn(f'iptables -A {chain} -j REJECT', cmd_strs)
        self.assertIn(f'iptables -A {chain} -p udp --dport 53 -j REJECT', cmd_strs)
        self.assertIn(f'iptables -A {chain} -p tcp --dport 53 -j REJECT', cmd_strs)
        self.assertIn(f'iptables -I DOCKER-USER 1 -i br-raytace -s 172.30.60.3 -j {chain}', cmd_strs)

        audit_policy = parse_egress_policy('mode: audit\ndefault: deny\n')
        audit_cmds = network.build_egress_iptables_commands(sid, '172.30.60.3', audit_policy)
        self.assertTrue(all(ignore for _, ignore in audit_cmds))

    def test_network_allow_resolved_ips_uses_port_restrictions(self):
        sid = 'rtp-' + 'b' * 32
        policy = parse_egress_policy("""
        mode: enforce
        default: deny
        rules:
          - action: allow
            domain: api.openai.com
            port: 443
        """)
        recorded = []

        class _FailCheck:
            returncode = 1

        def fake_runner(cmd, **kwargs):
            recorded.append((cmd, kwargs.get('check', False)))
            return _FailCheck()

        added = network.allow_resolved_ips(
            sid, policy, 'api.openai.com', ['104.18.7.192', '169.254.169.254'], runner=fake_runner,
        )
        dns_chain = network.egress_dns_chain_name(sid)
        self.assertEqual(
            added,
            [
                ['iptables', '-A', dns_chain, '-d', '104.18.7.192/32', '-p', 'tcp', '--dport', '443', '-j', 'ACCEPT'],
                ['iptables', '-A', dns_chain, '-d', '104.18.7.192/32', '-p', 'udp', '--dport', '443', '-j', 'ACCEPT'],
            ],
        )

    def test_dns_forwarder_enforces_and_records_blocked_network_fact_with_call_id(self):
        db = sqlite3.connect(':memory:')
        db.executescript(engine.SCHEMA)
        dns_forwarder.facts.clear()
        dns_forwarder.dirty.clear()
        dns_forwarder.pending.clear()
        self.addCleanup(dns_forwarder.facts.clear)
        self.addCleanup(dns_forwarder.dirty.clear)
        self.addCleanup(dns_forwarder.pending.clear)

        container = 'c' * 64
        sid = 'rtp-' + 'c' * 32
        at_ns = 1_800_000_000_000_000_000
        db.execute(
            'INSERT INTO resolver_calls VALUES (?,?,?,?,?,?,?)',
            (container, at_ns - 1_000_000, 42, '42', 'curl', 'curl https://evil.example.com', 'call_blocked_1'),
        )
        policy = parse_egress_policy("""
        mode: enforce
        default: deny
        rules:
          - action: allow
            domain: api.openai.com
            port: 443
        """)

        upstream_called = []
        allowed_ips = []

        def fake_upstream(pkt):
            upstream_called.append(pkt)
            return _build_dns_a_answer(pkt, '104.18.7.192')

        # 1. Disallowed domain is refused locally without calling upstream.
        blocked_query = _build_dns_query('evil.example.com')
        resp = dns_forwarder.handle_dns_query(
            db,
            '172.30.60.3',
            blocked_query,
            fake_upstream,
            asked_ns=at_ns,
            policy_override=policy,
            sandbox_id_override=sid,
            container_override=(container, False),
            ip_allow_hook=lambda *a: allowed_ips.append(a),
        )
        self.assertIsNotNone(resp)
        self.assertEqual(upstream_called, [])
        parsed = dns_forwarder.lookup(blocked_query, resp)
        self.assertEqual(parsed, ('evil.example.com', 1, 5, []))

        # 2. Allowed domain forwards upstream and calls ip_allow_hook.
        ok_query = _build_dns_query('api.openai.com')
        ok_resp = dns_forwarder.handle_dns_query(
            db,
            '172.30.60.3',
            ok_query,
            fake_upstream,
            asked_ns=at_ns + 10_000_000,
            policy_override=policy,
            sandbox_id_override=sid,
            container_override=(container, False),
            ip_allow_hook=lambda *a: allowed_ips.append(a),
        )
        self.assertEqual(len(upstream_called), 1)
        self.assertEqual(dns_forwarder.lookup(ok_query, ok_resp)[3], ['104.18.7.192'])
        self.assertEqual(len(allowed_ips), 1)
        self.assertEqual(allowed_ips[0][2:], ('api.openai.com', ['104.18.7.192']))

        # Settle pending lookups and verify both dns and blocked network facts carry call_id.
        for item in dns_forwarder.pending:
            dns_forwarder.settle(item, dns_forwarder.asker(db, container, item['at_ns']))
        net_facts = [f for f in dns_forwarder.facts.values() if f['kind'] == 'network']
        self.assertEqual(len(net_facts), 1)
        nf = net_facts[0]
        self.assertEqual(nf['host'], 'evil.example.com')
        self.assertEqual(nf['outcomes'], {'refused_by_policy': 1})
        self.assertEqual(nf['call_id'], 'call_blocked_1')
        self.assertEqual(nf['pid'], 42)
        self.assertTrue(nf['policy']['would_block'])
        self.assertFalse(nf['policy']['audit_only'])
        self.assertEqual(nf['policy']['mode'], 'enforce')

    def test_dns_forwarder_audit_mode_forwards_and_flags_would_block(self):
        db = sqlite3.connect(':memory:')
        db.executescript(engine.SCHEMA)
        dns_forwarder.facts.clear()
        dns_forwarder.dirty.clear()
        dns_forwarder.pending.clear()
        self.addCleanup(dns_forwarder.facts.clear)
        self.addCleanup(dns_forwarder.dirty.clear)
        self.addCleanup(dns_forwarder.pending.clear)

        policy = parse_egress_policy('mode: audit\ndefault: deny\n')
        query = _build_dns_query('unlisted.example.org')
        resp = dns_forwarder.handle_dns_query(
            db,
            '172.30.60.4',
            query,
            lambda pkt: _build_dns_a_answer(pkt, '93.184.216.34'),
            asked_ns=1_800_000_000_000_000_000,
            policy_override=policy,
            sandbox_id_override='rtp-' + 'd' * 32,
            container_override=('d' * 64, False),
        )
        self.assertEqual(dns_forwarder.lookup(query, resp)[3], ['93.184.216.34'])
        dns_forwarder.settle(dns_forwarder.pending[0], [])
        [df] = [f for f in dns_forwarder.facts.values() if f['kind'] == 'dns']
        self.assertTrue(df['policy']['would_block'])
        self.assertTrue(df['policy']['audit_only'])
        self.assertEqual(df['policy']['mode'], 'audit')

    def test_engine_connected_records_enforced_and_audit_policy_facts_with_call_id(self):
        eng = engine.Engine(':memory:', arch='aarch64', watch=False)
        eng.db = sqlite3.connect(':memory:')
        eng.db.executescript(engine.SCHEMA)
        box = engine.Sandbox('e' * 64)
        box.ip = '172.30.60.5'
        box.processes[77] = {
            'start_ns': '77',
            'ppid': 1,
            'name': 'curl',
            'argv': ['curl', 'https://blocked.example.com'],
            'call_id': 'call_net_77',
        }
        eng.db.execute(
            'INSERT INTO dns_cache VALUES (?,?,?,?)',
            (box.ip, '93.184.216.34', 'blocked.example.com', 1_800_000_000_000_000_000),
        )

        # Enforce mode blocks non-matching connection even if socket returned EINPROGRESS.
        box.egress_policy = parse_egress_policy('mode: enforce\ndefault: deny\n')
        eng.connected(box, {
            'kind': 'connect', 'family': 'inet', 'ip': '93.184.216.34', 'port': 443,
            'errno': engine.EINPROGRESS, 'pid': 77, 'ppid': 1, 'process_start_ns': '77',
            'timestamp_ns': '1800000000000000000',
        })
        [enforced_fact] = [f for f in eng.facts.values() if f['kind'] == 'network']
        self.assertEqual(enforced_fact['outcomes'], {'refused_by_policy': 1})
        self.assertEqual(enforced_fact['call_id'], 'call_net_77')
        self.assertTrue(enforced_fact['policy']['would_block'])
        self.assertFalse(enforced_fact['policy']['audit_only'])

        # Audit mode keeps real outcome while marking would_block + audit_only.
        eng.facts.clear()
        box.egress_policy = parse_egress_policy('mode: audit\ndefault: deny\n')
        eng.connected(box, {
            'kind': 'connect', 'family': 'inet', 'ip': '93.184.216.34', 'port': 443,
            'errno': 0, 'pid': 77, 'ppid': 1, 'process_start_ns': '77',
            'timestamp_ns': '1800000000001000000',
        })
        [audit_fact] = [f for f in eng.facts.values() if f['kind'] == 'network']
        self.assertEqual(audit_fact['outcomes'], {'connected': 1})
        self.assertTrue(audit_fact['policy']['would_block'])
        self.assertTrue(audit_fact['policy']['audit_only'])
        self.assertEqual(audit_fact['call_id'], 'call_net_77')

        # Private/reserved range remains refused_by_policy even in audit + default: allow.
        eng.facts.clear()
        box.egress_policy = parse_egress_policy('mode: audit\ndefault: allow\n')
        eng.connected(box, {
            'kind': 'connect', 'family': 'inet', 'ip': '169.254.169.254', 'port': 80,
            'errno': 0, 'pid': 77, 'ppid': 1, 'process_start_ns': '77',
            'timestamp_ns': '1800000000002000000',
        })
        [meta_fact] = [f for f in eng.facts.values() if f['kind'] == 'network']
        self.assertEqual(meta_fact['outcomes'], {'refused_by_policy': 1})
        self.assertFalse(meta_fact['policy']['audit_only'])

    def test_egress_policy_cli_validate_and_docs_sample_policy(self):
        docs_path = Path(__file__).resolve().parent.parent / 'docs' / 'egress-firewall.md'
        docs_text = docs_path.read_text(encoding='utf-8')
        match = re.search(r'## Sample `\.raytrace/egress\.yaml`.*?```yaml\n(.*?)```', docs_text, re.DOTALL)
        self.assertIsNotNone(match, 'Sample policy YAML block missing from docs/egress-firewall.md')
        sample_yaml = match.group(1)
        policy = parse_egress_policy(sample_yaml)
        self.assertEqual(policy.mode, 'enforce')
        self.assertEqual(policy.default, 'deny')
        self.assertTrue(policy.evaluate(host='registry.npmjs.org', port=443).allowed)
        self.assertTrue(policy.evaluate(host='pypi.org', port=443).allowed)
        self.assertTrue(policy.evaluate(host='api.github.com', port=443).allowed)
        self.assertTrue(policy.evaluate(host='api.anthropic.com', port=443).allowed)
        self.assertTrue(policy.evaluate(host='api.openai.com', port=443).allowed)
        self.assertFalse(policy.evaluate(host='exfil.attacker.example', port=443).allowed)

        with tempfile.TemporaryDirectory() as folder:
            good = Path(folder) / 'egress.yaml'
            good.write_text(sample_yaml, encoding='utf-8')
            out, err = io.StringIO(), io.StringIO()
            with redirect_stdout(out), redirect_stderr(err):
                self.assertEqual(egress_policy._cli(['--validate', str(good)]), 0)

            bad = Path(folder) / 'bad.yaml'
            bad.write_text('mode: broken\n', encoding='utf-8')
            out, err = io.StringIO(), io.StringIO()
            with redirect_stdout(out), redirect_stderr(err):
                self.assertEqual(egress_policy._cli(['--validate', str(bad)]), 1)
            self.assertIn('Invalid mode', err.getvalue())


    def test_pr198_review_fixes_firewall_precedence_ports_and_outcomes(self):
        sid = 'rtp-' + 'f' * 32
        chain = network.egress_chain_name(sid)
        dns_chain = network.egress_dns_chain_name(sid)

        # 1. DOCKER-USER jump inserts immediately before -j RETURN, after global rules.
        class _FakeDockerUser:
            returncode = 0
            stdout = (
                "-N DOCKER-USER\n"
                "-A DOCKER-USER -i br-raytace -d 169.254.0.0/16 -j REJECT\n"
                "-A DOCKER-USER -j RETURN\n"
            )

        policy_order = parse_egress_policy("""
        mode: enforce
        default: deny
        rules:
          - action: allow
            domain: api.github.com
          - action: deny
            cidr: 140.82.0.0/16
        """)
        cmds = network.build_egress_iptables_commands(
            sid, '172.30.60.9', policy_order, runner=lambda *a, **kw: _FakeDockerUser(),
        )
        cmd_strs = [' '.join(c) for c, _ in cmds]
        self.assertIn(f'iptables -I DOCKER-USER 2 -i br-raytace -s 172.30.60.9 -j {chain}', cmd_strs)
        # Domain jump appears before lower-priority CIDR deny rule.
        self.assertLess(
            cmd_strs.index(f'iptables -A {chain} -j {dns_chain}'),
            cmd_strs.index(f'iptables -A {chain} -d 140.82.0.0/16 -j REJECT'),
        )

        # 2. Port-specific deny before wildcard domain allow denies port 22 without unrestricted ACCEPT.
        port_deny_policy = parse_egress_policy("""
        mode: enforce
        default: deny
        rules:
          - action: deny
            domain: api.github.com
            port: 22
          - action: allow
            domain: "*.github.com"
        """)

        class _FailCheck:
            returncode = 1

        added_port_deny = network.allow_resolved_ips(
            sid, port_deny_policy, 'api.github.com', ['140.82.112.6'], runner=lambda *a, **kw: _FailCheck(),
        )
        self.assertIn(
            ['iptables', '-I', dns_chain, '1', '-d', '140.82.112.6/32', '-p', 'tcp', '--dport', '22', '-j', 'REJECT'],
            added_port_deny,
        )
        self.assertIn(
            ['iptables', '-A', dns_chain, '-d', '140.82.112.6/32', '-j', 'ACCEPT'],
            added_port_deny,
        )

        # 3. default: allow + deny domain actively emits REJECT in RT_DN_<id>.
        default_allow_policy = parse_egress_policy("""
        mode: enforce
        default: allow
        rules:
          - action: deny
            domain: blocked.example.com
            port: 443
        """)
        added_default_allow = network.allow_resolved_ips(
            sid, default_allow_policy, 'blocked.example.com', ['93.184.216.34'], runner=lambda *a, **kw: _FailCheck(),
        )
        self.assertIn(
            ['iptables', '-I', dns_chain, '1', '-d', '93.184.216.34/32', '-p', 'tcp', '--dport', '443', '-j', 'REJECT'],
            added_default_allow,
        )

        # 4. Engine does not mark errno == 0 connections as refused_by_policy.
        eng = engine.Engine(':memory:', arch='aarch64', watch=False)
        eng.db = sqlite3.connect(':memory:')
        eng.db.executescript(engine.SCHEMA)
        box = engine.Sandbox('f' * 64)
        box.ip = '172.30.60.10'
        box.egress_policy = parse_egress_policy('mode: enforce\ndefault: deny\n')
        eng.connected(box, {
            'kind': 'connect', 'family': 'inet', 'ip': '93.184.216.34', 'port': 443,
            'errno': 0, 'pid': 88, 'ppid': 1, 'process_start_ns': '88',
            'timestamp_ns': '1800000000003000000',
        })
        [ok_fact] = [f for f in eng.facts.values() if f['kind'] == 'network']
        self.assertEqual(ok_fact['outcomes'], {'connected': 1})
        self.assertNotIn('policy', ok_fact)


    def test_pr198_review_item6_validation_and_ipv6_rejected(self):
        # 1. ip: rejects CIDR notation (must use cidr: instead).
        with self.assertRaisesRegex(ValueError, 'invalid ip'):
            parse_egress_policy('mode: enforce\ndefault: deny\nrules:\n  - action: allow\n    ip: 1.2.3.0/24\n')

        # 2. IPv6 loopback, ULA, and link-local addresses remain unconditionally protected.
        policy = parse_egress_policy('mode: enforce\ndefault: allow\n')
        for v6_private in ('::1', 'fc00::1', 'fe80::1'):
            decision = policy.evaluate(ip=v6_private, port=443)
            self.assertFalse(decision.allowed, f'Expected {v6_private} to be blocked')
            self.assertEqual(decision.action, 'deny')

        # 3. Duplicate keys raise ValueError even if PyYAML is installed.
        with self.assertRaisesRegex(ValueError, 'duplicate key'):
            parse_egress_policy('mode: enforce\nmode: audit\n')


if __name__ == '__main__':
    unittest.main()
