# RayTrace CLI Command Reference (`v1.0.0`)

Install via npm or PyPI:

```sh
npm install -g @raytrace-cli/cli
# or: pip install raytrace-cli
# or: uv tool install raytrace-cli
```

---

## Local Daemon & Setup

Commands for running RayTrace locally on your machine (proxy, Claude Code hook, local dashboard, and Lima VM diagnostics).

| Command | Description |
|---|---|
| `raytrace setup [--yes] [--no-claude-code] [--no-start] [--openrouter-key <key>]` | First-time setup: installs the Claude Code hook, writes `~/.raytrace/config.env`, and starts the local proxy. |
| `raytrace start` | Start the local RayTrace proxy and dashboard daemon. |
| `raytrace stop` | Stop the local RayTrace daemon. |
| `raytrace status` | Show local proxy status, hook state, and data directory. |
| `raytrace open` | Open the local dashboard in your browser and sign it in. |
| `raytrace doctor [--json]` | Check Node, settings, Claude Code hook, proxy, bridge, and local VM prerequisites (`--json` prints checks and problem count as JSON). |
| `raytrace uninstall [--purge] [--yes]` | Stop RayTrace and remove the Claude Code hook. `--purge` also removes `~/.raytrace` and the local Lima VM. |
| `raytrace --version` (`-v`) | Print the installed CLI version. |

---

## Authentication

| Command | Description |
|---|---|
| `raytrace auth login` | Sign in (or create a RayTrace account) via browser device flow. |
| `raytrace auth status` | Show the signed-in account and active organization. |
| `raytrace auth logout` | Remove saved cloud credentials from this machine. |
| `raytrace --code <code>` | Redeem an invite/credit code on the signed-in account. |

---

## Sandboxes (`raytrace sandbox`)

Create, derive, inspect, and manage isolated gVisor sandboxes locally (`--local`) or in RayTrace Cloud.

### Create a sandbox

```sh
# From the current Git repository (cloud or local)
raytrace sandbox create [--local] [--name <name>] [--size small|medium|large] \
  [--agent claude|codex|gemini|agy] [--env-profile <name>] [--connect [--repo owner/name]] [--yes]

# From a published org Master Sandbox (cloud; works with a repo or --empty)
raytrace sandbox create --from-master <master> [--empty] [--name <name>] \
  [--size small|medium|large] [--env-profile <name>] [--connect [--repo owner/name]]

# Child sandbox from an existing parent sandbox (cloud or local)
raytrace sandbox create --from <parent-id> [--local] [--name <name>] \
  [--size small|medium|large] [--empty] \
  [--inherit <scopes>] [--inherit-git none|read|write] \
  [--env-profile <name>] [--parent-turn <trace-id>]
```

#### `--inherit` scopes (when using `--from <parent-id>`)

`--inherit <scopes>` is an **exact comma-separated set** that **replaces** the defaults (it does not add to them):

- **Omitted:** defaults to `workspace,env` (or `env` only when `--empty` is passed).
- **Explicit:** only the listed scopes are inherited (e.g., `--inherit workspace,env,secrets`; `--inherit auth` inherits only `auth` with an empty workspace; `--inherit none` inherits nothing).
- **Conflicts:** `--empty` cannot be combined with `--inherit workspace`, and `none` cannot be combined with any other scope.

| Scope | Behavior |
|---|---|
| `workspace` | Clones `/workspace` via fast copy-on-write reflink and carries over file guardrails and blocked commands. |
| `env` | Clones `/opt/env` dependencies via copy-on-write reflink when the parent has one. |
| `secrets` | Inherits the parent's cloud **Env Profile** (re-checked against caller RBAC; exec-time only and scrubbed from traces). |
| `auth` | Copies allowlisted Claude/Codex login files only (never `.ssh`, `.aws`, `.npmrc`, or arbitrary `/home/node` files). On cloud, restricted strictly to the parent's owner. |
| `none` | Inherits nothing: empty `/workspace`, no `/opt/env`, no Env Profile, and a fresh `/home/node`. |

> `--inherit-git none|read|write` (cloud only, default `none`) is strictly attenuated to at most the parent's permission level. Children with `write` access push only to their own `raytrace/<child-id>/` branch prefix.

### Connect & manage sandboxes

| Command | Description |
|---|---|
| `raytrace connect [id] [--local] [--claude \| --codex \| --gemini \| --agy] [--agent <name>]` | Open an interactive shell in a sandbox (alias: `raytrace sandbox shell [id]`). `--claude`, `--codex`, `--gemini`, or `--agy` (or `--agent agy`) launches that agent directly. |
| `raytrace sandbox list [--local]` | List live sandboxes with status, size, master, env profile, and parent lineage. |
| `raytrace sandbox start [id] [--size small\|medium\|large]` | Start a stopped or archived sandbox (optionally resizing on cloud). |
| `raytrace sandbox stop [id]` | Stop a running sandbox while keeping its files. |
| `raytrace sandbox keep-alive [id]` | Pause cloud idle auto-stop for 60 minutes. |
| `raytrace sandbox destroy [id] [--yes] [--keep-traces \| --delete-logs \| --keep-logs]` | Delete a sandbox. On paid cloud plans, `--keep-traces` retains recorded traces until your retention date; locally, `--keep-logs` archives logs to `~/.raytrace/archive/`. |
| `raytrace sandbox repos [id] [--add owner/name[:read\|write] ...] [--remove owner/name ...] [--connect]` | View or update attached GitHub repositories on a cloud sandbox. `--connect` with one `--add` clones it into `/workspace`. |
| `raytrace sandbox env-profile [id] [<profile> \| --detach]` | View, attach, or detach an Env Profile on a live cloud sandbox. |
| `raytrace sandbox files <name> [--restrict <path>] [--report <path>] [--clear <path>]` | View or update file guardrails on a local sandbox (cloud guardrails are configured in the dashboard's **Initial scan**). |

---

## Master Sandboxes (`raytrace master`)

Org-scoped reusable `/opt/env` dependency snapshots (Python venvs, global npm packages, Cargo/Go toolchains, CLIs) cloned into new sandboxes in `<1s` via copy-on-write. Management commands require an org admin role (individuals are admin of their personal org).

| Command | Description |
|---|---|
| `raytrace master list` | List org masters, active version, snapshot size, dependency summary, ABI rebuild recommendations, and org storage usage. |
| `raytrace master inspect <id-or-name>` | Show full snapshot version history, installed packages, setup script, and setup sandbox ID (admins). |
| `raytrace master create <name> [--size small\|medium\|large] [--description <text>] [--default-env-profile <profile>] [--setup-script <script>]` | Create a new Master and start its setup sandbox so you can install packages into `/opt/env`. |
| `raytrace master publish <id-or-name> [--no-wait]` | Scan `/opt/env` for credential leaks and installed packages, snapshot it, back it up, and promote the new active version. |
| `raytrace master update <id-or-name> [--description <text>] [--default-env-profile <profile> \| --clear-default-env-profile] [--setup-script <script>]` | Update a Master's metadata or defaults. |
| `raytrace master rollback <id-or-name> <version>` | Switch the Master's `active_version` to any earlier `ready` snapshot version. |
| `raytrace master delete <id-or-name> [--yes]` | Soft-delete the Master, destroy its setup sandbox, and free snapshot storage quota. Existing sandboxes created from it continue working. |

---

## Env Profiles (`raytrace env-profile`)

Org-scoped secrets encrypted at rest (AES-256-GCM), injected **at exec time only**, never persisted to container images or `docker inspect`, and automatically scrubbed (`[REDACTED:env:<KEY>]`) from recorded traces and command output.

| Command | Description |
|---|---|
| `raytrace env-profile list` | List usable Env Profiles (key names only; never plaintext values). |
| `raytrace env-profile create <name> [--from-file <path>] [--var KEY=VALUE ...] [--description <text>] [--admin-only]` | Create an encrypted Env Profile (prompts interactively without echo when no vars are passed). |
| `raytrace env-profile update <id-or-name> [--set KEY=VALUE ...] [--unset KEY ...] [--from-file <path>] [--description <text>] [--admin-only \| --member-usable]` | Rotate keys, add/remove variables, or update metadata. Changes take effect immediately for new shells and commands. |
| `raytrace env-profile delete <id-or-name> [--yes]` | Delete a profile and detach it from any sandboxes using it. |

---

## Traces, Sharing & PR Reports

| Command | Description |
|---|---|
| `raytrace upload logs [--sandbox <name>] [--dry-run] [--yes]` | Compress and upload a local sandbox's recorded evidence to `https://app.raytracer.si`. |
| `raytrace upload status` | Show your cloud plan's evidence storage usage. |
| `raytrace export <trace-id> [--format markdown\|json\|html\|otlp] [--output <file>]` | Export a recorded trace to Markdown, JSON,, offline HTML, or [OTLP/JSON](otlp-export.md). |
| `raytrace share <trace-id> [--fork]` | Create a time-limited cloud share link (`--fork` permits viewers to run isolated Playground replays without your credentials). |
| `raytrace share --list` | List your active share links. |
| `raytrace share --revoke <share-id>` | Revoke an active share link. |
| `raytrace report <trace-id> [--pr <number>] [--sandbox <rtp-id>] [--link] [--dry-run]` | Generate (or post via `gh`) a redacted pull-request summary of commands, exit codes, file changes, and cost. |

---

## Editor MCP, Agents & Model Keys

| Command | Description |
|---|---|
| `raytrace mcp` | Run the stdio MCP server for Claude Code, Cursor, VS Code, or Codex (`npx -y @raytrace-cli/cli@latest mcp`). |
| `raytrace codex [args...]` | Launch Codex routed through your local RayTrace proxy. |
| `raytrace gemini [args...]` | Launch Gemini CLI (`@google/gemini-cli`) routed through your local RayTrace proxy. |
| `raytrace agy [args...]` | Launch Antigravity CLI (`agy`) routed through your local RayTrace proxy. |
| `raytrace key` | Show configured optional dashboard AI keys (`openrouter`, `typesafe`, `local`). |
| `raytrace key openrouter [--remove]` | Set or remove your OpenRouter key (summaries, recaps, Chain of thought proposals). |
| `raytrace key typesafe [--remove]` | Set or remove your TypeSafe (Jev) key (Chain of thought probability ranking and command severity). |
| `raytrace key local --url <url> --model <model> [--api-key <key>] [--remove]` | Set or remove a local OpenAI-compatible server for step summaries. |

### Gemini CLI (`@google/gemini-cli`)

Run Gemini CLI inside an isolated RayTrace sandbox or directly on your host with every prompt, model response, token/cost metric, and tool call recorded through the RayTrace proxy:

1. **Credentials:** Export your Gemini API key before launching:
   ```sh
   export GEMINI_API_KEY="your-gemini-api-key"
   ```
2. **Sandbox:**
   ```sh
   raytrace sandbox create --agent gemini       # add --local for a local Lima VM sandbox
   raytrace connect my-box --gemini            # or: raytrace connect my-box --agent gemini
   ```
   Inside the sandbox, `@google/gemini-cli` is preinstalled with managed `/etc/gemini-cli/settings.json` (`GEMINI_CLI_SYSTEM_SETTINGS_PATH`), guardrail hooks for restricted files and blocked commands, and a local loopback relay that sets `GOOGLE_GEMINI_BASE_URL` and `GEMINI_API_BASE` so requests flow through `RAYTRACE_BROKER` with sandbox session attribution.
3. **Host CLI:**
   ```sh
   raytrace gemini [args...]
   ```
   Starts the local RayTrace proxy if needed and sets `GOOGLE_GEMINI_BASE_URL`, `GEMINI_API_BASE`, `RAYTRACE_PROXY_URL`, and session headers (`x-raytace-session-id`, `x-raytace-session-started-at`, `x-raytace-agent: gemini`) while forwarding `/v1beta/models/*:generateContent` and `:streamGenerateContent` requests upstream to Google's Generative Language API.
4. **Tool-call normalization & attribution:** Built-in Gemini CLI tools (`run_shell_command` / `shell`, `read_file`, `write_file`, `edit_file` / `replace`, `list_directory`, `glob`, `grep` / `search_file_content`, `web_fetch`, `google_web_search`) map to RayTrace's canonical tool-call shape (`Bash`, `Read`, `Write`, `Edit`, `LS`, `Glob`, `Grep`, `WebFetch`, `WebSearch`) for runtime attribution, file-access policy checks, call assessment, dashboard **Prompts**, `raytrace export`, and `raytrace report`.

### Antigravity CLI (`agy`)

Run Google Antigravity CLI (`agy`) inside an isolated RayTrace sandbox or directly on your host:

1. **API-key proxy routing vs. Google account sign-in:**
   - **API-key mode (routed through RayTrace proxy):** `agy` routes model calls through `GOOGLE_GEMINI_BASE_URL` (`/v1beta/models/*:generateContent` and `:streamGenerateContent`) only when `GEMINI_API_KEY` is exported **and** `~/.gemini/antigravity-cli/settings.json` has `"modelProvider": "gemini"`:
     ```sh
     export GEMINI_API_KEY="your-gemini-api-key"
     # In ~/.gemini/antigravity-cli/settings.json: { "modelProvider": "gemini" }
     raytrace agy [args...]
     ```
     Inside a sandbox, if `GEMINI_API_KEY` (or `AGY_API_KEY` / `ANTIGRAVITY_API_KEY`) is set and `AGY_ADC_AUTH` is not `true`, RayTrace automatically sets `"modelProvider": "gemini"` in `~/.gemini/antigravity-cli/settings.json` and points `GOOGLE_GEMINI_BASE_URL` / `GEMINI_API_BASE` at the sandbox relay (`127.0.0.1:18798`), recording exchanges with `provider=agy` and never storing API keys or tokens.
   - **Google-account OAuth / ADC mode:** When `modelProvider` is unset (or `AGY_ADC_AUTH=true` with `GOOGLE_APPLICATION_CREDENTIALS`), `agy` authenticates via Google OAuth or Application Default Credentials and talks directly to Google's Antigravity / Vertex endpoints, bypassing `GOOGLE_GEMINI_BASE_URL`. Inside a RayTrace sandbox, gVisor still records every command, file change, and network connection independently of model proxy capture.
2. **Sandbox usage & hooks:**
   ```sh
   raytrace sandbox create --agent agy       # add --local for a local Lima VM sandbox
   raytrace connect my-box --agy            # or: raytrace connect my-box --agent agy
   ```
   The sandbox image installs the pinned compiled `agy` binary (`/usr/local/bin/agy`) with `AGY_CLI_DISABLE_AUTO_UPDATE=true`, launches `agy --dangerously-skip-permissions`, and wires `PreToolUse` / `PostToolUse` guardrail hooks in `~/.gemini/config/hooks.json` (`/opt/raytace-agy/hook.mjs`) to enforce restricted files and blocked commands.
3. **Tool-call normalization & attribution:** Antigravity tools (`run_command`, `view_file`, `view_file_outline`, `write_to_file`, `replace_file_content`, `multi_replace_file_content`, `list_dir`, `find_by_name`, `grep_search`, `read_url_content`, `search_web`, `command_status`, `ask_permission`, `invoke_subagent`) and PascalCase parameters (`CommandLine`, `TargetFile`, `AbsolutePath`, `DirectoryPath`, `SearchPath`) map to RayTrace's canonical tool-call shape (`Bash`, `Read`, `Write`, `Edit`, `LS`, `Glob`, `Grep`, `WebFetch`, `WebSearch`, `BashOutput`, `AskUserQuestion`, `Agent`) for runtime attribution and reporting.
