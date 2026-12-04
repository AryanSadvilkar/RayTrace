# External Service Access (GitHub Relay for Local Sandboxes)

Local RayTrace sandboxes run without host credentials inside the container. When you attach GitHub repositories to a local sandbox, `git` traffic and narrow pull-request creation route through the host-side sandbox bridge (`proxy/sandbox-bridge.mjs` → `proxy/github-relay.mjs`), which injects the host user's GitHub token at request time and enforces strict branch and fork policies.

## 1. Prerequisites on the host

Sign in with the GitHub CLI on your host machine (or set `GH_TOKEN`):

```sh
gh auth login
```

RayTrace resolves credentials on the host at request time via `GH_TOKEN` / `GITHUB_TOKEN` or `gh auth token`. **Your GitHub token is never written into the sandbox container, `~/.raytrace/sandboxes.json`, `/etc/gitconfig`, or recorded evidence.**

## 2. Attaching and connecting repositories

Create a local sandbox connected to the current project's GitHub `origin` (or `--repo owner/name`):

```sh
raytrace sandbox create --local --connect
raytrace sandbox create --local --connect --repo owner/name
```

Manage attached repositories on an existing local sandbox (by name or `rtp-...` ID):

```sh
raytrace sandbox repos my-box                              # list attached repos
raytrace sandbox repos my-box --add owner/name             # attach read/write
raytrace sandbox repos my-box --add owner/lib:read         # attach read-only (push & PR blocked)
raytrace sandbox repos my-box --remove owner/lib           # detach
raytrace sandbox repos my-box --add owner/name --connect   # attach and clone into /workspace
```

When one or more repositories are attached, RayTrace writes a root-owned `/etc/gitconfig` inside the local sandbox:

```ini
[url "<bridgeBase>/raytace/github/"]
	insteadOf = https://github.com/
	insteadOf = git@github.com:
	insteadOf = ssh://git@github.com/
[http "<bridgeBase>/raytace/github/"]
	extraHeader = x-raytace-sandbox-token: <sandbox-token>
```

Plain `git fetch`, `git pull`, and `git push` inside `/workspace` route transparently through the host relay over the existing sandbox bridge port (`8799` by default).

## 3. Policy & branch rules

Before forwarding any `git-receive-pack` request upstream to `https://github.com/<owner>/<repo>.git/git-receive-pack`, `proxy/github-relay.mjs` parses the pkt-line ref-update commands and enforces:

- **Attached repos only:** requests for unattached `owner/name` repositories are rejected (`403`).
- **Read/write modes:** repositories attached with `:read` reject `git-receive-pack` and PR creation (`403`).
- **Work branches only:** pushes are allowed **only** to `refs/heads/raytrace/<sandboxId>/...` (or the 8-character prefix `refs/heads/raytrace/<id-prefix>/...` matching `raytrace sandbox create --connect`). Pushes to `main`, `master`, arbitrary `refs/heads/*`, or `refs/tags/*` are rejected (`403`).
- **No ref deletions:** any command with `newSha` equal to all zeros (`0000000000000000000000000000000000000000`) is rejected (`403`).
- **Playground forks blocked:** any request originating from a Playground fork (`rtf-...` / `isFork` / `x-raytace-fork-id`) is rejected (`403`).

## 4. Narrow PR creation endpoint

The relay exposes an allowlisted PR creation endpoint on the sandbox bridge:

```http
POST /raytace/github/repos/<owner>/<repo>/pulls
```

(Also reachable at `POST /raytace/github/<owner>/<repo>/pulls`.)

It validates that:
- The caller is not a Playground fork and the repository is attached read/write.
- `head` starts with `raytrace/<sandboxId>/` (or `raytrace/<8-char>/`) without cross-repo `:` prefixes.
- Only allowlisted fields (`title`, `head`, `base`, optional `body`, `draft`, `maintainer_can_modify`) are forwarded to `POST https://api.github.com/repos/<owner>/<repo>/pulls`.
- Only safe PR metadata (`number`, `html_url`, `state`, `title`, `head`, `base`) is returned.

## 5. External-access evidence & dashboard

Every `info_refs`, `fetch`, `push` (allowed or policy-rejected with `reason`), and `create_pr` (with `prUrl`) is recorded in `external_access_events` (`proxy/evidence-store.mjs`) with zero secrets and surfaced in:
- **Sandbox evidence** (`dashboard/app/sandbox-view.tsx`) for each prompt trace (`trace.externalAccess`).
- **Sandboxes** (`dashboard/app/sandboxes-view.tsx`) and **Initial scan → Activity** (`dashboard/app/sandbox-activity.tsx`).

## 6. Connector architecture

External integrations implement the connector contract in `proxy/external-connector.mjs`:
- `id`: unique connector identifier (e.g. `'github'`)
- `service`: canonical service name (`'github'`)
- `validateRequest(context)`: policy verification before upstream dispatch
- `injectAuth(headers, auth)`: request-time credential injection
- `redactHeaders(headers)`: header & token scrubbing
- `recordEvidence(store, event)`: zero-secret evidence recording

`proxy/connectors/github.mjs` implements this contract for GitHub (`createGitHubConnector`).
