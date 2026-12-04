FROM node:22-bookworm-slim
# Exact agent versions, always given: setup.py passes this core's tested ones
# (agents.json) or a host layer's pinned ones, and checks the image has them.
ARG CLAUDE_CODE_VERSION
ARG CODEX_VERSION
ARG GEMINI_CLI_VERSION
RUN test -n "$CLAUDE_CODE_VERSION" && test -n "$CODEX_VERSION" && test -n "$GEMINI_CLI_VERSION" \
    || { echo "CLAUDE_CODE_VERSION, CODEX_VERSION, and GEMINI_CLI_VERSION are required" >&2; exit 1; }
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates python3 python3-venv python3-pip curl ripgrep \
    && rm -rf /var/lib/apt/lists/*
RUN npm install -g "@openai/codex@${CODEX_VERSION}" "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" "@google/gemini-cli@${GEMINI_CLI_VERSION}"
RUN mkdir -p /workspace /opt/env/bin /opt/env/npm /opt/env/pnpm /opt/env/cargo /opt/env/rustup /opt/env/go /opt/env/playwright /opt/env/cache/uv /opt/env/cache/pip \
    && python3 -m venv /opt/env/venv \
    && chown -R node:node /workspace /opt/env
USER node
WORKDIR /workspace
# Keep user-installed runtimes/packages in /opt/env (mounted as a volume when
# persisted across sandboxes) while pinning credential config files to /home/node.
ENV HOME=/home/node \
    CODEX_HOME=/home/node/.codex \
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
