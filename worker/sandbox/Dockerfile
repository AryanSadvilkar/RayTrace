FROM node:22-bookworm-slim
# Exact agent versions, always given: setup.py passes this core's tested ones
# (agents.json) or a host layer's pinned ones, and checks the image has them.
ARG CLAUDE_CODE_VERSION
ARG CODEX_VERSION
ARG GEMINI_CLI_VERSION
ARG AGY_VERSION
RUN test -n "$CLAUDE_CODE_VERSION" && test -n "$CODEX_VERSION" && test -n "$GEMINI_CLI_VERSION" && test -n "$AGY_VERSION" \
    || { echo "CLAUDE_CODE_VERSION, CODEX_VERSION, GEMINI_CLI_VERSION, and AGY_VERSION are required" >&2; exit 1; }
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates python3 python3-venv python3-pip curl ripgrep \
    && rm -rf /var/lib/apt/lists/*
RUN npm install -g "@openai/codex@${CODEX_VERSION}" "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" "@google/gemini-cli@${GEMINI_CLI_VERSION}"
RUN set -eu; \
    arch="$(uname -m)"; \
    case "$arch" in \
        x86_64|amd64) \
            agy_plat="linux_amd64"; \
            agy_url="https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.24-5270640559783936/linux-x64/cli_linux_x64.tar.gz"; \
            agy_sha512="00366289579d1e30e65a8b98ffff59ede938f3c2faf0b216701e2c78f0e9b71406026a93fced86aec98746e52f4c509cf7f5a2a96831d0441de1f34da1e20fe4" ;; \
        aarch64|arm64) \
            agy_plat="linux_arm64"; \
            agy_url="https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.24-5270640559783936/linux-arm/cli_linux_arm64.tar.gz"; \
            agy_sha512="5349ccec3d7bafc36cbdd06237a190717c24df57288cbcc26636fec4b9d2f366ff7337cc1c64c50e028ad251de2a48e1b83baaa0682fba7921e5e3149936186c" ;; \
        *) echo "Unsupported architecture for Antigravity CLI: $arch" >&2; exit 1 ;; \
    esac; \
    if [ "$AGY_VERSION" != "1.5.24" ]; then \
        manifest="$(curl -fsSL "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/${agy_plat}.json")"; \
        m_ver="$(printf '%s\n' "$manifest" | sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')"; \
        test "$m_ver" = "$AGY_VERSION" || { echo "Requested AGY_VERSION=$AGY_VERSION does not match manifest version $m_ver" >&2; exit 1; }; \
        agy_url="$(printf '%s\n' "$manifest" | sed -n 's/.*"url"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')"; \
        agy_sha512="$(printf '%s\n' "$manifest" | sed -n 's/.*"sha512"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')"; \
    fi; \
    curl -fsSL -o /tmp/agy.tar.gz "$agy_url"; \
    echo "${agy_sha512}  /tmp/agy.tar.gz" | sha512sum -c -; \
    tar -xzf /tmp/agy.tar.gz -C /tmp antigravity; \
    install -m 0755 /tmp/antigravity /usr/local/bin/agy; \
    rm -f /tmp/agy.tar.gz /tmp/antigravity
RUN mkdir -p /workspace /opt/env/bin /opt/env/npm /opt/env/pnpm /opt/env/cargo /opt/env/rustup /opt/env/go /opt/env/playwright /opt/env/cache/uv /opt/env/cache/pip \
    && python3 -m venv /opt/env/venv \
    && chown -R node:node /workspace /opt/env
USER node
WORKDIR /workspace
# Keep user-installed runtimes/packages in /opt/env (mounted as a volume when
# persisted across sandboxes) while pinning credential config files to /home/node.
ENV HOME=/home/node \
    CODEX_HOME=/home/node/.codex \
    AGY_CLI_DISABLE_AUTO_UPDATE=true \
    VIRTUAL_ENV=/opt/env/venv \
    NPM_CONFIG_PREFIX=/opt/env/npm \
    PNPM_HOME=/opt/env/pnpm \
    CARGO_HOME=/opt/env/cargo \
    RUSTUP_HOME=/opt/env/rustup \
    GOPATH=/opt/env/go \
    PLAYWRIGHT_BROWSERS_PATH=/opt/env/playwright \
    UV_CACHE_DIR=/opt/env/cache/uv \
    PIP_CACHE_DIR=/opt/env/cache/pip \
    NPM_CONFIG_USERCONFIG=/home/node/.npmrc \
    PIP_CONFIG_FILE=/home/node/.config/pip/pip.conf \
    NETRC=/home/node/.netrc \
    DOCKER_CONFIG=/home/node/.docker \
    PATH=/opt/env/venv/bin:/opt/env/npm/bin:/opt/env/pnpm:/opt/env/bin:/opt/env/cargo/bin:/opt/env/go/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
