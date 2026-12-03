# Sandbox Egress Firewall

RayTrace sandboxes can enforce an outbound network policy so agents only reach approved domains, IP addresses, CIDRs, and ports.

## How it works

- **Policy discovery:** When you run `raytrace sandbox create`, RayTrace automatically looks for `.raytrace/egress.yaml` in your repository root, or uses the file passed via `--egress <file>`.
- **Tamper-resistant storage:** The validated policy is stored host-side (root-only under `/var/lib/raytace/egress/`), outside `/workspace` and `/home/node`. Agents inside the sandbox cannot read or modify it.
- **Two-layer enforcement:**
  - **DNS layer (`dns_forwarder.py`):** Evaluates domain rules (exact and `*.domain` wildcards). In `enforce` mode, disallowed domain lookups receive `REFUSED` before any upstream query or socket connection happens.
  - **Network layer (`network.py`):** Installs per-sandbox `iptables` rules on the sandbox bridge (`DOCKER-USER` → `RT_EG_<id>`) for IP/CIDR/port rules and dynamically opens only the ports allowed for resolved domains.
- **Private & reserved range protection:** Ranges in `network.REJECTED` (`10.0.0.0/8`, `127.0.0.0/8`, `169.254.0.0/16`, `172.16.0.0/12`, `192.168.0.0/16`, `100.64.0.0/10`, `0.0.0.0/8`, `224.0.0.0/4`) remain unconditionally blocked—even under `mode: audit`, `default: allow`, or DNS rebinding attempts.
- **Audit vs. enforce:**
  - `mode: audit` permits traffic while flagging violations (`would_block`) in the runtime database and dashboard so you can discover what an agent needs before locking down.
  - `mode: enforce` (default) blocks disallowed DNS lookups and outbound connections and records each blocked attempt next to the triggering command and tool call in the dashboard.

## Policy schema

```yaml
mode: enforce   # "enforce" (default) or "audit"
default: deny   # "deny" (default) or "allow"
rules:
  - action: allow            # "allow" or "deny"
    domain: api.openai.com   # exact domain or quoted wildcard (e.g. "*.github.com")
    port: 443                # optional integer or list of integers (1..65535)
  - action: deny
    cidr: 198.51.100.0/24    # valid IPv4/IPv6 IP (`ip:`) or CIDR (`cidr:`)
    port: [80, 443]
```

Rules are evaluated **top-to-bottom** (first match wins), falling back to `default`. Wildcard domains must be quoted in YAML (for example `"*.github.com"`) and match subdomains only (`api.github.com` matches `*.github.com`; `github.com` and `evilgithub.com` do not).

## Sample `.raytrace/egress.yaml` for coding agents

This policy allows npm, PyPI, GitHub, and major LLM model providers while denying all other outbound traffic by default:

```yaml
mode: enforce
default: deny

rules:
  # Package registries (npm & PyPI)
  - action: allow
    domain: registry.npmjs.org
    port: 443
  - action: allow
    domain: registry.yarnpkg.com
    port: 443
  - action: allow
    domain: pypi.org
    port: 443
  - action: allow
    domain: files.pythonhosted.org
    port: 443

  # GitHub (git HTTPS, API, release/raw downloads)
  - action: allow
    domain: github.com
    port: 443
  - action: allow
    domain: "*.github.com"
    port: 443
  - action: allow
    domain: "*.githubusercontent.com"
    port: 443

  # LLM model providers
  - action: allow
    domain: api.anthropic.com
    port: 443
  - action: allow
    domain: api.openai.com
    port: 443
  - action: allow
    domain: generativelanguage.googleapis.com
    port: 443
  - action: allow
    domain: openrouter.ai
    port: 443
```

## Recommended rollout

1. Save the policy above to `.raytrace/egress.yaml` with `mode: audit`.
2. Create a sandbox (automatically detected, or override with `--egress <file>`):

   ```sh
   raytrace sandbox create --local
   # or override with an explicit policy file:
   raytrace sandbox create --local --egress path/to/egress.yaml
   ```

3. Run your agent and inspect **Sandbox evidence** and **Activity → NETWORK** in the dashboard (`raytrace open`). Any destination marked `would block · audit` shows the exact command, tool call (`#N`), matched rule, and reason.
4. Add any legitimate hosts your workflow needs, then switch `mode: enforce` to block all other egress.
