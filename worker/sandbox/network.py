"""Dedicated VM firewall: agent egress cannot reach private networks or VM services."""
import ipaddress
import json
import os
from pathlib import Path
import subprocess
import threading

_ALLOW_IPS_LOCK = threading.Lock()

BRIDGE_INTERFACE = 'br-raytace'
EGRESS_POLICIES = Path('/var/lib/raytace/egress')

# Lima's user-mode network provides DNS at this address, and the Mac's model
# bridge behind it.
LIMA_HOST = '192.168.5.2'
# Elsewhere the sandbox manager reaches this host over SSH and listens on the
# sandbox network's own gateway (a reverse tunnel, see control_api.py)...
GATEWAY = '172.30.60.1'
# What sandboxes read as /etc/resolv.conf: the host's own forwarder (dns_forwarder.py) on
# their gateway, which writes down each lookup and sends it on to UPSTREAM.
RESOLV = Path('/etc/raytace/resolv.conf')
UPSTREAM = Path('/etc/raytace/upstream-dns')
# Where a sandbox may not connect: private, link-local and multicast ranges,
# and with them the VM's services and the cloud metadata server. engine.py
# reads this list to call a connection there refused, whatever the call returned.
REJECTED = ['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8',
            '169.254.0.0/16', '172.16.0.0/12', '192.168.0.0/16', '224.0.0.0/4']
# The manager's bridge as sandboxes address it; projects.py puts it in their env.
BRIDGE = Path('/etc/raytace/bridge')
# A host layer may put a front before the bridge on the gateway (a port that
# forwards to it): it writes the front's port here, and sandboxes then address
# the front, while the bridge itself is kept in BRIDGE_UPSTREAM. engine.py
# counts both as RayTrace's own. The direct way stays open, for sandboxes
# made before the front.
BRIDGE_FRONT = Path('/etc/raytace/bridge-front')
BRIDGE_UPSTREAM = Path('/etc/raytace/bridge-upstream')


def run(*args):
    subprocess.run(args, check=True)


def resolver():
    """The resolver the host's forwarder sends sandboxes' lookups on to."""
    # RAYTACE_DNS is set once at setup (sudo drops it on later runs from
    # run.py), so the address already written wins after that. A cloud VM
    # sets a public resolver: its own DNS server is the metadata server
    # (169.254.169.254 on GCP), which the rules below must keep blocked.
    if os.environ.get('RAYTACE_DNS'):
        return os.environ['RAYTACE_DNS']
    if UPSTREAM.exists():
        return UPSTREAM.read_text().split()[0]
    # A host set up before the forwarder: its sandboxes asked the resolver themselves.
    if RESOLV.exists() and RESOLV.read_text().split()[1] != GATEWAY:
        return RESOLV.read_text().split()[1]
    return LIMA_HOST


def private_bridge():
    """...or, hosted, the control plane's bridge at its private address:port
    (RAYTACE_BRIDGE, set once at setup like RAYTACE_DNS, then kept in BRIDGE)."""
    if os.environ.get('RAYTACE_BRIDGE'):
        return os.environ['RAYTACE_BRIDGE']
    source = BRIDGE_UPSTREAM if BRIDGE_UPSTREAM.exists() else BRIDGE
    written = source.read_text().strip().removeprefix('http://') if source.exists() else ''
    return written if written and not written.startswith((LIMA_HOST + ':', GATEWAY + ':')) else None


def front_port():
    """The port of the front before the bridge, or None without one."""
    try:
        port = int(BRIDGE_FRONT.read_text().strip())
    except (OSError, ValueError):
        return None
    return port if 0 < port < 65536 and port != 53 else None


def write_bridge(direct):
    """Writes where sandboxes reach the bridge; the front's port when they reach it through one."""
    port = front_port()
    if port:
        BRIDGE_UPSTREAM.write_text(direct + '\n')
        BRIDGE.write_text(f'http://{GATEWAY}:{port}\n')
        return port
    BRIDGE_UPSTREAM.unlink(missing_ok=True)
    BRIDGE.write_text(f'http://{direct}\n')
    return None


def egress_chain_name(sid):
    """Deterministic iptables chain name (<= 22 chars) for one sandbox's egress rules."""
    stem = str(sid).removeprefix('rtp-').removeprefix('rtf-')[:16]
    return f'RT_EG_{stem}'


def egress_dns_chain_name(sid):
    """Sub-chain holding dynamically allowed resolved IPs for one sandbox's domain rules."""
    stem = str(sid).removeprefix('rtp-').removeprefix('rtf-')[:16]
    return f'RT_DN_{stem}'


def load_sandbox_policy(sid):
    """Load the host-stored `EgressPolicy` for `sid`, or None when none is configured."""
    if not sid:
        return None
    path = EGRESS_POLICIES / f'{sid}.json'
    try:
        data = json.loads(path.read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return None
    try:
        from . import egress_policy
    except ImportError:
        import egress_policy
    if isinstance(data, dict) and 'raw_yaml' in data and 'rules' not in data:
        return egress_policy.parse_egress_policy(data['raw_yaml'])
    return egress_policy.EgressPolicy.from_dict(data)


def _docker_user_insert_index(chain, box_ip, runner=None):
    """Return the 1-based rule index in `DOCKER-USER` immediately before `-j RETURN`.

    Counts existing rules after the global bridge/rejected rules while excluding
    one copy of this sandbox's own jump rule (which `cleanup` deletes before the
    new `-I DOCKER-USER` runs). Falls back to appending after existing rules or
    `1` when `DOCKER-USER` cannot be inspected.
    """
    exec_fn = runner or subprocess.run
    try:
        listed = exec_fn(['iptables', '-S', 'DOCKER-USER'], capture_output=True, text=True)
    except (OSError, subprocess.SubprocessError):
        return 1
    if getattr(listed, 'returncode', 1) != 0:
        return 1
    stale_rules = {
        f'-A DOCKER-USER -i {BRIDGE_INTERFACE} -s {box_ip} -j {chain}',
        f'-A DOCKER-USER -i {BRIDGE_INTERFACE} -s {box_ip}/32 -j {chain}',
    }
    removed_stale = False
    rule_num = 0
    for line in listed.stdout.splitlines():
        stripped = line.strip()
        if not stripped.startswith('-A DOCKER-USER '):
            continue
        if not removed_stale and stripped in stale_rules:
            removed_stale = True
            continue
        rule_num += 1
        if stripped == '-A DOCKER-USER -j RETURN':
            return rule_num
    return rule_num + 1


def build_egress_iptables_commands(sid, box_ip, policy, insert_index=None, runner=None):
    """Return the ordered `(cmd, ignore_error)` tuples to enforce `policy` for `box_ip`.

    In `enforce` mode, per-sandbox rules live in `RT_EG_<id>`, inserted into
    `DOCKER-USER` before `-j RETURN` (after the global bridge and `REJECTED`
    rules). External UDP/TCP port 53 is rejected so sandboxes cannot bypass the
    host DNS forwarder. Static IP/CIDR rules and `-j RT_DN_<id>` (placed at the
    first domain rule) preserve YAML precedence, followed by the policy
    `default` (`REJECT` or `RETURN`).
    In `audit` mode or when `policy` is None, any per-sandbox chain is removed.
    """
    chain = egress_chain_name(sid)
    dns_chain = egress_dns_chain_name(sid)
    cleanup = [
        (['iptables', '-D', 'DOCKER-USER', '-i', BRIDGE_INTERFACE, '-s', box_ip, '-j', chain], True),
        (['iptables', '-F', chain], True),
        (['iptables', '-X', chain], True),
        (['iptables', '-F', dns_chain], True),
        (['iptables', '-X', dns_chain], True),
    ]
    if policy is None or policy.mode != 'enforce':
        return cleanup

    pos = insert_index if insert_index is not None else _docker_user_insert_index(chain, box_ip, runner=runner)

    commands = list(cleanup)
    commands.extend([
        (['iptables', '-N', dns_chain], False),
        (['iptables', '-N', chain], False),
    ])
    # Block external DNS (port 53) on forwarded traffic so sandboxes cannot
    # bypass the host forwarder (dns_forwarder.py on GATEWAY:53 via INPUT).
    for proto in ('udp', 'tcp'):
        commands.append((['iptables', '-A', chain, '-p', proto, '--dport', '53', '-j', 'REJECT'], False))

    dns_jump_added = False
    for rule in policy.rules:
        if rule.domain is not None:
            if not dns_jump_added:
                commands.append((['iptables', '-A', chain, '-j', dns_chain], False))
                dns_jump_added = True
            continue
        if rule.network is None or rule.network.version != 4:
            continue
        target = 'ACCEPT' if rule.action == 'allow' else 'REJECT'
        cidr = str(rule.network)
        if rule.ports:
            for port in rule.ports:
                for proto in ('tcp', 'udp'):
                    commands.append((['iptables', '-A', chain, '-d', cidr, '-p', proto, '--dport', str(port), '-j', target], False))
        else:
            commands.append((['iptables', '-A', chain, '-d', cidr, '-j', target], False))

    if not dns_jump_added:
        commands.append((['iptables', '-A', chain, '-j', dns_chain], False))
    commands.append((['iptables', '-A', chain, '-j', 'REJECT' if policy.default == 'deny' else 'RETURN'], False))
    commands.append((['iptables', '-I', 'DOCKER-USER', str(pos), '-i', BRIDGE_INTERFACE, '-s', box_ip, '-j', chain], False))
    return commands


def build_resolved_ip_commands(sid, ip, ports=None, *, denied_ports=(), deny_all=False):
    """Return idempotent iptables commands for a DNS-resolved IPv4 in `RT_DN_<id>`.

    - `ports is None`: permit all ports (after rejecting any `denied_ports`).
    - `ports == ()` (empty tuple/collection): NEVER treated as unrestricted allow;
      only `denied_ports` or `deny_all` rules (if any) are emitted.
    - `ports` non-empty: permit only those TCP/UDP ports.
    """
    try:
        addr = ipaddress.ip_address(ip)
    except ValueError:
        return []
    if addr.version != 4:
        return []
    dns_chain = egress_dns_chain_name(sid)
    cidr = f'{addr}/32'
    cmds = []
    if denied_ports:
        for port in denied_ports:
            for proto in ('tcp', 'udp'):
                cmds.append(['iptables', '-C', dns_chain, '-d', cidr, '-p', proto, '--dport', str(port), '-j', 'REJECT'])
                cmds.append(['iptables', '-I', dns_chain, '1', '-d', cidr, '-p', proto, '--dport', str(port), '-j', 'REJECT'])
    if ports is None:
        cmds.append(['iptables', '-C', dns_chain, '-d', cidr, '-j', 'ACCEPT'])
        cmds.append(['iptables', '-A', dns_chain, '-d', cidr, '-j', 'ACCEPT'])
    elif ports:
        for port in ports:
            for proto in ('tcp', 'udp'):
                cmds.append(['iptables', '-C', dns_chain, '-d', cidr, '-p', proto, '--dport', str(port), '-j', 'ACCEPT'])
                cmds.append(['iptables', '-A', dns_chain, '-d', cidr, '-p', proto, '--dport', str(port), '-j', 'ACCEPT'])
    if deny_all and ports is not None:
        cmds.append(['iptables', '-C', dns_chain, '-d', cidr, '-j', 'REJECT'])
        cmds.append(['iptables', '-A', dns_chain, '-d', cidr, '-j', 'REJECT'])
    return cmds


def apply_egress_policy(sid, box_ip, policy):
    """Apply (or clear in audit mode) per-sandbox iptables rules for `sid` at `box_ip`."""
    if not box_ip:
        return
    for cmd, ignore_err in build_egress_iptables_commands(sid, box_ip, policy):
        if ignore_err:
            subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        else:
            run(*cmd)


def remove_egress_policy(sid, box_ip=None):
    """Remove per-sandbox iptables chains for `sid` (best-effort)."""
    chain = egress_chain_name(sid)
    dns_chain = egress_dns_chain_name(sid)
    if box_ip:
        subprocess.run(['iptables', '-D', 'DOCKER-USER', '-i', BRIDGE_INTERFACE, '-s', box_ip, '-j', chain],
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    else:
        # Remove any jump rule referencing this sandbox's chain even if box_ip is no longer known.
        listed = subprocess.run(['iptables', '-S', 'DOCKER-USER'], capture_output=True, text=True)
        if listed.returncode == 0:
            for line in listed.stdout.splitlines():
                if line.startswith('-A DOCKER-USER ') and line.rstrip().endswith(f' -j {chain}'):
                    parts = line.split()
                    subprocess.run(['iptables', '-D', 'DOCKER-USER', *parts[2:]],
                                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    for target_chain in (chain, dns_chain):
        subprocess.run(['iptables', '-F', target_chain], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        subprocess.run(['iptables', '-X', target_chain], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def allow_resolved_ips(sid, policy, host, addresses, runner=None):
    """Apply resolved IPv4 allow/deny rules for a DNS lookup under `enforce` mode."""
    if policy is None or policy.mode != 'enforce' or not sid or not addresses:
        return []
    applied = []
    exec_fn = runner or subprocess.run
    with _ALLOW_IPS_LOCK:
        for address in addresses:
            allowed, allow_ports, deny_ports = policy.resolved_ip_port_rules(host, address)
            deny_all = deny_ports is None
            effective_denied = () if deny_ports is None else deny_ports
            if not allowed and not effective_denied and not deny_all:
                continue
            cmds = build_resolved_ip_commands(
                sid,
                address,
                ports=allow_ports,
                denied_ports=effective_denied,
                deny_all=deny_all,
            )
            # Paired as (-C check, -A/-I rule).
            for idx in range(0, len(cmds), 2):
                check_cmd, add_cmd = cmds[idx], cmds[idx + 1]
                res = exec_fn(check_cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                if getattr(res, 'returncode', 1) != 0:
                    exec_fn(add_cmd, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                    applied.append(add_cmd)
    return applied


if __name__ == '__main__':
    dns = resolver()
    UPSTREAM.write_text(dns + '\n')
    RESOLV.write_text(f'nameserver {GATEWAY}\n')
    if subprocess.run(['docker', 'network', 'inspect', 'raytace-egress'], stdout=subprocess.DEVNULL,
                      stderr=subprocess.DEVNULL).returncode:
        run('docker', 'network', 'create', '--driver=bridge', '--subnet=172.30.60.0/24',
            '--opt=com.docker.network.bridge.name=br-raytace', 'raytace-egress')
    def rule(chain, *args):
        if subprocess.run(['iptables', '-C', chain, *args], stderr=subprocess.DEVNULL).returncode:
            run('iptables', '-I', chain, '1', *args)
    for destination in REJECTED:
        rule('DOCKER-USER', '-i', 'br-raytace', '-d', destination, '-j', 'REJECT')
    rule('INPUT', '-i', 'br-raytace', '-j', 'REJECT')
    # Only DNS is exempted, and only at the host's forwarder on the gateway.
    # The rule that let sandboxes ask the resolver itself is taken away: a
    # lookup that went round the forwarder would be one nobody wrote down.
    for protocol in ['udp', 'tcp']:
        rule('INPUT', '-i', 'br-raytace', '-d', GATEWAY, '-p', protocol, '--dport', '53', '-j', 'ACCEPT')
        former = ['DOCKER-USER', '-i', 'br-raytace', '-d', dns, '-p', protocol, '--dport', '53', '-j', 'ACCEPT']
        if not subprocess.run(['iptables', '-C', *former], stderr=subprocess.DEVNULL).returncode:
            run('iptables', '-D', *former)
    # Only the authenticated model and transcript bridge. Its management API rejects this Host.
    bridge = private_bridge()
    if bridge:
        # Above the private-range rejects: this one address and port, nothing else on the VPC.
        address, port = bridge.rsplit(':', 1)
        rule('DOCKER-USER', '-i', 'br-raytace', '-d', address, '-p', 'tcp', '--dport', port, '-j', 'ACCEPT')
        direct = bridge
    elif dns == LIMA_HOST:
        rule('DOCKER-USER', '-i', 'br-raytace', '-d', LIMA_HOST,
             '-p', 'tcp', '--dport', '8799', '-j', 'ACCEPT')
        direct = f'{LIMA_HOST}:8799'
    else:
        rule('INPUT', '-i', 'br-raytace', '-d', GATEWAY,
             '-p', 'tcp', '--dport', '8799', '-j', 'ACCEPT')
        direct = f'{GATEWAY}:8799'
    front = write_bridge(direct)
    if front:
        rule('INPUT', '-i', 'br-raytace', '-d', GATEWAY, '-p', 'tcp', '--dport', str(front), '-j', 'ACCEPT')
