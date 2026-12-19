# syntax=docker/dockerfile:1.18

FROM node:24.5.0-bookworm-slim AS node
FROM oven/bun:latest AS bun
FROM ghcr.io/astral-sh/uv:0.11.16 AS uv

# Runtimes and shared libraries needed at run time. Every later stage builds on this one.
FROM ubuntu:26.04 AS runtime-base

ENV DEBIAN_FRONTEND=noninteractive
ENV TZ=America/Toronto
ENV XDG_CACHE_HOME=/usr/lib/linkus-dinkus/cache

# libgtk-3-0t64, libasound2t64, and libx11-xcb1 cover the shared libraries in camoufox's ELF NEEDED headers;
# dbus-x11 satisfies libgtk-3-0t64's dbus-session-bus dependency without pulling in systemd.
RUN apt-get update \
    && apt-get install --yes --no-install-recommends \
        ca-certificates \
        dbus-x11 \
        libasound2t64 \
        libgtk-3-0t64 \
        libx11-xcb1 \
        poppler-utils \
        python3 \
        tzdata \
    && rm --recursive --force /var/lib/apt/lists/* \
    && ln --symbolic --force "/usr/share/zoneinfo/${TZ}" /etc/localtime \
    && printf '%s\n' "${TZ}" > /etc/timezone

COPY --from=node /usr/local/ /usr/local/
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun

RUN corepack enable pnpm \
    && corepack prepare pnpm@11.24.0 --activate

# Python virtual environments link to the runtime base's /usr/bin/python3, so the final image needs that same interpreter.
FROM runtime-base AS python-build

ENV UV_PYTHON=/usr/bin/python3
ENV UV_PYTHON_DOWNLOADS=never
ENV UV_LINK_MODE=copy

COPY --from=uv /uv /usr/local/bin/uv

# camoufox-cli has a git+https dependency, so uv sync needs git during build.
RUN apt-get update \
    && apt-get install --yes --no-install-recommends git \
    && rm --recursive --force /var/lib/apt/lists/*

FROM runtime-base AS node-dependencies

WORKDIR /opt/linkus-dinkus
COPY .npmrc package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile --prod

FROM python-build AS spreadsheet-mcp

ARG SPREADSHEET_MCP_REVISION=598f4f53febe8ff4466b2babb582eaa9ef803745

ADD https://github.com/shyndman/spreadsheet-mcp.git#${SPREADSHEET_MCP_REVISION} /opt/linkus-dinkus/.tools/spreadsheet-mcp
RUN uv sync --directory /opt/linkus-dinkus/.tools/spreadsheet-mcp --frozen --no-dev

FROM python-build AS camoufox

ADD https://github.com/shyndman/camoufox-cli.git /opt/linkus-dinkus/.tools/camoufox-cli
RUN --mount=type=secret,id=github_token,env=GITHUB_TOKEN \
    uv sync --directory /opt/linkus-dinkus/.tools/camoufox-cli --no-dev --prerelease=allow \
    && /opt/linkus-dinkus/.tools/camoufox-cli/.venv/bin/camoufox fetch

FROM python-build AS service-dependencies

WORKDIR /opt/linkus-dinkus/service
COPY service/pyproject.toml service/uv.lock ./
RUN uv sync --frozen --no-dev

FROM runtime-base

RUN userdel ubuntu \
    && useradd \
        --uid 1000 \
        --user-group \
        --home-dir /var/lib/linkus-dinkus \
        --create-home \
        --shell /usr/sbin/nologin \
        linkus-dinkus \
    && chmod 0700 /var/lib/linkus-dinkus \
    && chown --recursive linkus-dinkus:linkus-dinkus /usr/lib/linkus-dinkus/cache

WORKDIR /opt/linkus-dinkus

COPY --from=node-dependencies /opt/linkus-dinkus/node_modules/ node_modules/
COPY --from=spreadsheet-mcp /opt/linkus-dinkus/.tools/spreadsheet-mcp/ .tools/spreadsheet-mcp/
COPY --from=camoufox /opt/linkus-dinkus/.tools/camoufox-cli/ .tools/camoufox-cli/
COPY --from=camoufox --chown=linkus-dinkus:linkus-dinkus /usr/lib/linkus-dinkus/cache/ /usr/lib/linkus-dinkus/cache/
COPY --from=service-dependencies /opt/linkus-dinkus/service/.venv/ service/.venv/

ARG OMP_VERSION=latest
RUN npm install --global --omit=dev "@oh-my-pi/pi-coding-agent@${OMP_VERSION}"

COPY .npmrc package.json pnpm-lock.yaml pnpm-workspace.yaml AGENTS.md omp.yml tsconfig.json ./
COPY .omp/mcp.container.json .omp/mcp.json
COPY .omp/extensions/ .omp/extensions/
COPY bin/ bin/
COPY migrations/ migrations/
COPY src/ src/
COPY service/*.py service/
COPY service/templates/ service/templates/
COPY service/static/ service/static/

RUN ln --symbolic /var/lib/linkus-dinkus snapshots

ENV HOME=/var/lib/linkus-dinkus
ENV GOOGLE_SERVICE_ACCOUNT_FILE=/etc/linkus-dinkus/secrets/google-service-account.json
ENV LOG_FORMAT=json
ENV NODE_PATH=/opt/linkus-dinkus/node_modules
ENV WEB_HOST=0.0.0.0
ENV WEB_PORT=8080

EXPOSE 8080

USER linkus-dinkus
CMD ["/bin/sh", "-c", "/opt/linkus-dinkus/service/.venv/bin/python /opt/linkus-dinkus/service/migrate_db.py && exec /opt/linkus-dinkus/service/.venv/bin/python /opt/linkus-dinkus/service/linkus_service.py"]
