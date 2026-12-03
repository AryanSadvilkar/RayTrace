import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildMultipartUpload, packable, resolveEgressPolicy } from '../src/sandbox.mjs';
import { countBlockedNetworkFacts, networkChipForFact, networkPolicyPresentation } from '../dashboard/app/egress-activity.ts';

// The egress policy engine runs in the VM under Python; its tests are Python too (test_egress_policy.py).
const script = fileURLToPath(new URL('./test_egress_policy.py', import.meta.url));
const cli = fileURLToPath(new URL('../bin/raytrace.mjs', import.meta.url));
const python = spawnSync('python3', ['--version']);

test('sandbox egress policy unit tests pass', { skip: python.error ? 'python3 not installed' : false }, () => {
  const run = spawnSync('python3', ['-B', script], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
});

test('resolveEgressPolicy discovers .raytrace/egress.yaml, overrides via --egress, and rejects invalid files', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'raytrace-egress-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  assert.equal(resolveEgressPolicy({ root: dir }), null);

  mkdirSync(join(dir, '.raytrace'), { recursive: true });
  writeFileSync(join(dir, '.raytrace', 'egress.yaml'), 'mode: audit\ndefault: deny\nrules:\n  - action: allow\n    domain: api.openai.com\n    port: 443\n');
  const discovered = resolveEgressPolicy({ root: dir });
  assert.equal(discovered.source, join(dir, '.raytrace', 'egress.yaml'));
  assert.equal(discovered.policy.mode, 'audit');
  assert.equal(discovered.policy.rules.length, 1);

  const override = join(dir, 'custom.yaml');
  writeFileSync(override, 'mode: enforce\ndefault: deny\nrules:\n  - action: allow\n    cidr: 198.51.100.0/24\n');
  const overridden = resolveEgressPolicy({ egressFile: override, root: dir });
  assert.equal(overridden.source, override);
  assert.equal(overridden.policy.mode, 'enforce');

  assert.throws(() => resolveEgressPolicy({ egressFile: join(dir, 'missing.yaml') }), (err) => err.exitCode === 2 && /not found/i.test(err.message));

  const badFile = join(dir, 'bad.yaml');
  writeFileSync(badFile, 'mode: enforce\nrules:\n  - action: allow\n    domain: example.com\n    port: 70000\n');
  assert.throws(() => resolveEgressPolicy({ egressFile: badFile }), (err) => err.exitCode === 2 && /Invalid egress policy/i.test(err.message));
});

test('.raytrace/egress.yaml is excluded from sandbox workspace packing and multipart upload supports egress_policy', () => {
  assert.equal(packable('.raytrace/egress.yaml'), false);
  const { contentType, body } = buildMultipartUpload({ name: 'demo', egress_policy: 'mode: enforce\n' }, Buffer.from('tarbytes'));
  assert.match(contentType, /^multipart\/form-data; boundary=/);
  assert.ok(body.toString('utf8').includes('egress_policy'));
});

test('CLI help documents --egress flag for sandbox create', () => {
  const res = spawnSync(process.execPath, [cli, '--help'], {
    encoding: 'utf8',
    env: { ...process.env, RAYTRACE_NO_UPDATE_CHECK: '1' },
  });
  assert.equal(res.status, 0);
  assert.match(res.stdout, /--egress <file>/);
});

test('dashboard egress presentation and chips clearly distinguish enforced blocks from audit would-blocks', () => {
  const enforcedFact = {
    id: 'f1',
    ip: '',
    port: 53,
    host: 'evil.example.com',
    effect: 'connect',
    count: 2,
    outcomes: { refused_by_policy: 2 },
    basis: { syscall: 'dns_lookup' },
    policy: {
      mode: 'enforce',
      action: 'deny',
      would_block: true,
      audit_only: false,
      matched_rule: { action: 'deny', domain: '*.example.com' },
      reason: 'Denied by rule #1',
    },
  };
  const auditFact = {
    id: 'f2',
    ip: '93.184.216.34',
    port: 443,
    host: 'unlisted.org',
    effect: 'connect',
    count: 1,
    outcomes: { connected: 1 },
    policy: {
      mode: 'audit',
      action: 'deny',
      would_block: true,
      audit_only: true,
      matched_rule: null,
      reason: 'Default policy (deny) (audit mode)',
    },
  };

  assert.equal(networkPolicyPresentation(enforcedFact).status, 'enforced_block');
  assert.equal(networkPolicyPresentation(enforcedFact).badge, 'blocked · enforced');
  assert.equal(networkPolicyPresentation(auditFact).status, 'audit_would_block');
  assert.equal(networkPolicyPresentation(auditFact).badge, 'would block · audit');
  assert.deepEqual(countBlockedNetworkFacts([enforcedFact, auditFact]), { enforced: 1, audit: 1 });

  const words = {
    refused_by_policy: ['blocked by policy', 'Blocked by egress policy'],
    connected: ['connected', 'Connected'],
  };
  const times = (n) => (n > 1 ? ` ×${n}` : '');
  const chip1 = networkChipForFact(enforcedFact, words, times);
  assert.equal(chip1.fail, true);
  assert.match(chip1.text, /^blocked evil\.example\.com \(DNS\) \(enforced\) ×2$/);
  assert.match(chip1.title, /Denied by rule #1/);
  assert.match(chip1.title, /deny domain:\*\.example\.com/);

  const chip2 = networkChipForFact(auditFact, words, times);
  assert.equal(chip2.warn, true);
  assert.match(chip2.text, /^would block unlisted\.org:443 \(audit\)$/);
  assert.match(chip2.title, /Default policy \(deny\) \(audit mode\)/);
});
