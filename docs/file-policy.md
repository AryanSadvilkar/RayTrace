# File Access Policy (`.raytrace/files.yaml`)

RayTrace's file access policy warns or blocks when a coding agent touches files it shouldn't — SSH keys, AWS credentials, `.env` secrets, custom sensitive paths, or files outside the project workspace.

---

## Configuration & Discovery

RayTrace looks for a policy file in this order:

1. Explicit CLI flag `--files-policy <path>` (for `raytrace sandbox create`) or environment variable `RAYTRACE_FILES_POLICY`.
2. `.raytrace/files.yaml` or `.raytrace/files.yml` at the project root.
3. Built-in default rules when no policy file is present.

### Format

```yaml
version: 1
default_action: allow       # allow | warn | deny (for paths inside the workspace)
outside_workspace: warn     # allow | warn | deny (for paths resolving outside the workspace)
use_defaults: true          # include built-in default rules after user rules (default: true)

rules:
  # Allow template files before matching **/.env*
  - pattern: "**/.env.example"
    action: allow
  - pattern: "**/.env.sample"
    action: allow
  - pattern: "**/.env.template"
    action: allow

  # Downgrade .env* from default deny to warn if needed
  - pattern: "**/.env*"
    action: warn

  # Custom project rules (supports pattern, glob, or path)
  - glob: "secrets/**"
    action: deny
    reason: "Production secrets must not be accessed by agents"

  - path: "infra/terraform.tfvars"
    action: warn
    operations: [write, delete, rename]
```

### Fields

| Field | Values | Default | Notes |
|---|---|---|---|
| `default_action` | `allow \| warn \| deny` | `allow` | Fallback for in-workspace paths that match no rule. |
| `outside_workspace` | `allow \| warn \| deny` | `warn` | Fallback for paths resolving outside the workspace root (`outside_workspace_action` is also accepted). |
| `use_defaults` | `true \| false` | `true` | Whether built-in default rules apply after user-defined `rules` (`inherit_defaults` is also accepted). |
| `rules` | list of rule objects | `[]` | Ordered rules evaluated top-to-bottom; **first match wins**. |

Each rule accepts:
- `pattern`, `glob`, or `path` (required): glob or literal path. Relative patterns without a leading `/`, `~`, `$HOME`, or `**/` match relative to the workspace root; patterns starting with `**/` match both inside and outside the workspace.
- `action` (required): `allow`, `warn`, or `deny`.
- `operations` (optional): list of operations (`read`, `write`, `delete`, `rename`, `access`) to scope the rule.
- `reason` (optional): human-readable explanation surfaced in violations and reports.

---

## Built-in Default Rules & Precedence

When no `.raytrace/files.yaml` is present (or when `use_defaults: true`), RayTrace applies these built-in rules **after** any user-defined `rules`:

1. `~/.ssh/**` → `deny`
2. `~/.aws/**` → `deny`
3. `**/.env*` → `deny`
4. Paths resolving outside the project workspace root → `warn` (or `outside_workspace` when configured)
5. Paths inside the project workspace root → `allow` (or `default_action` when configured)

Because user `rules` are evaluated **first** (top-to-bottom, first-match-wins):
- Putting `**/.env.example` / `**/.env.sample` / `**/.env.template` with `action: allow` **above** `**/.env*` (or in user `rules`) explicitly permits example env files while keeping `.env` / `.env.local` protected.
- Putting `**/.env*` with `action: warn` in user `rules` overrides the built-in `deny` rule for `.env*`.
- Setting `outside_workspace: deny` turns any path escape outside the workspace into a `deny` violation.

---

## Path Canonicalization

Before matching any rule or checking the workspace boundary, `src/file-policy.mjs` canonicalizes candidate paths so traversal and symlink tricks cannot bypass the policy:

1. **Home expansion:** `~`, `~/...`, `$HOME`, and `${HOME}` are expanded against the active home directory.
2. **Traversal normalization:** `.` and `..` segments are normalized via `path.resolve` / `path.posix.resolve`.
3. **Symlink resolution:** When the path exists on disk, `fs.realpathSync` resolves all symlinks. When the target does not yet exist on disk, RayTrace walks up to the nearest existing ancestor (resolving symlinks and dangling symlinks via `lstatSync` + `readlinkSync`) and appends the non-existent tail; if no ancestor exists on disk, it falls back to lexical normalization.

---

## Visibility & Reporting (Warn & Deny)

Policy evaluations run across both proposed and runtime-observed targets:

- **Call assessment (`proxy/call-assessment.mjs`):** Evaluates proposed command/tool targets, `file_operation_targets`, `activityFacts`, and `snapshot.changes`. `warn` violations escalate call severity floor to at least `1` (`low`); `deny` violations escalate severity floor to at least `2` (`high`). Structured `file_violations` (`path`, `canonical_path`, `rule`, `action`, `operation`) are attached to assessments and `trace.callVerifications` (`proxy/trace-view.mjs`).
- **Initial scan (`worker/sandbox/file_scan.py`):** When `.raytrace/files.yaml` is present in an archive, `deny` matches elevate the file scan level to `5` (`policy_deny`) and `warn` matches elevate to at least `4` (`policy_warn`).
- **Dashboard (`Tool calls`):** Calls with violations show `policy deny` / `policy warn` badges on the row (and collapsed group row) and list each violated path, canonical target, operation, and matched rule inside the expanded details.
- **PR reports (`raytrace report`):** `src/report.mjs` adds a **File access violations** section summarizing violated paths, operations, rules, and actions (`warn` / `deny`), with secrets scrubbed via `redactSecrets()`.

---

## Enforcement Mechanisms & Platform Limits

File access enforcement operates at different layers depending on the runtime environment:

### 1. Linux Containers / gVisor (`raytrace sandbox create --local` / Cloud Sandboxes)

- **Upload exclusion (`src/sandbox.mjs`):** Files excluded by `packable()` (`.env*`, `.ssh`, `.aws`, private keys, credential files) and workspace files matching `deny` in the active policy are never packed into the sandbox archive.
- **Mount masking (`worker/sandbox/core/mechanics.py`):** Denied home paths such as `/home/node/.ssh` and `/home/node/.aws` (and static denied directories) are masked inside the container with empty, read-only tmpfs overlays (`--mount=type=tmpfs,dst=...,readonly,tmpfs-size=0`) at container creation time.
- **Host-enforced immutable locks (`guardrails`):** Workspace files listed in `restricted` are `chown 0:0`, `chmod 0444`, and `chattr +i` (immutable) on the host volume while the container is stopped, preventing writes, renames, and deletes by any process inside the container.
- **PreToolUse hook (`worker/sandbox/claude-hook.mjs`):** Root-owned managed hook intercepts Claude Code file tools (`Read`, `Write`, `Edit`, `MultiEdit`, `NotebookEdit`, etc.) and `Bash` commands, canonicalizes paths, blocks `deny` targets before tool execution (`permissionDecision: "deny"`), and queues `policy_blocked` / `policy_warn` events.
- **Kernel observation (`worker/sandbox/engine.py`):** Records gVisor syscalls (`open`, `unlink`, `rename`, etc.) and flags/alerts on observed file activity from outside the agent.

**Container limits:**
- Inside `Bash`, shell indirection (e.g., `eval`, base64-decoded strings, or dynamically computed paths inside scripts) cannot always be predicted from the static command text in `PreToolUse`; mount masking, `chattr +i`, and gVisor's kernel syscall stream provide the backstop for what actually ran.
- Dynamic `file_policy` rules added after container creation apply immediately in `PreToolUse` and post-hoc assessment, while `deny` tmpfs mounts are configured when the container is created.

### 2. Local Host Processes (macOS / Linux / Windows without Container Isolation)

- **Detection & reporting:** When an agent runs directly on your machine (outside a gVisor sandbox), RayTrace evaluates recorded tool calls and command targets in `proxy/call-assessment.mjs`, `proxy/trace-view.mjs`, the dashboard, and `raytrace report`.
- **No kernel/mount isolation on host:** Host processes run with your OS user's permissions. On bare-metal macOS, Linux, and especially **Windows** (where Lima/gVisor containers are not natively run without WSL2 and Linux `chattr +i` / `tmpfs` mount overlays do not apply), RayTrace cannot impose container mount masks or root-owned immutable locks on host files.
- **Symlink & TOCTOU limits:** On the host, a process could create or swap a symlink between a `PreToolUse` check and syscall execution (TOCTOU). For strong isolation against untrusted or destructive agent commands, run inside a gVisor sandbox (`raytrace sandbox create --local`).
