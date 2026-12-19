# Docker deployment

The image runs as `linkus-dinkus` (UID/GID 1000) under Compose's `init`
process. Its long-running Python process (`service/linkus_service.py`) waits
5 minutes by default before activating the page-watch schedule (pass
`--start-immediately` to run immediately), schedules page watches in-process
with DigonIO `scheduler`, and supervises the Telegram bookmark bot.

## Host requirements

Use a Linux Docker Engine host with Docker Compose v2. The published image
targets `linux/amd64`; other architectures need emulation. No special container
privileges or inbound network ports are needed; outbound HTTPS must reach the
LLM provider, Google Sheets, Telegram, Langfuse, and watched pages.

## Configure

Create a private environment file outside the repository, for example
`/etc/linkus-dinkus/container.env`, readable only by the deploying administrator:

```dotenv
LLM_PROVIDER_URL=https://your-gateway.example/
LLM_PROVIDER_API_TOKEN=replace-with-gateway-token
LLM_PROVIDER_MODEL_PROVIDER=replace-with-model-provider
LLM_PROVIDER_MODEL_ID=replace-with-model-id
DECISION_MODEL_URL=https://your-decision-gateway.example/
DECISION_MODEL_API_TOKEN=replace-with-decision-token
DECISION_MODEL_ID=replace-with-decision-model-id
TELEGRAM_BOT_TOKEN=replace-with-bot-token
TELEGRAM_CHAT_ID=replace-with-chat-id
TELEGRAM_JOB_CHAT_ID=replace-with-job-chat-id
# Optional: mirror every job-feed run notification to a debug chat.
# TELEGRAM_DEBUG_JOB_CHAT_ID=replace-with-debug-job-chat-id
LANGFUSE_BASE_URL=https://langfuse.example/
LANGFUSE_PUBLIC_KEY=pk-lf-replace-with-public-key
LANGFUSE_SECRET_KEY=sk-lf-replace-with-secret-key
# Optional: defaults to production in compose.yml.
# LANGFUSE_TRACING_ENVIRONMENT=production
GOOGLE_SERVICE_ACCOUNT_PATH=/etc/linkus-dinkus/google-service-account.json
# Optional: pin an immutable GitHub-built image rather than latest.
# LINKUS_IMAGE=ghcr.io/shyndman/linkus-dinkus:sha-FULL_COMMIT_SHA
```

All four `LLM_PROVIDER_*` values are required. The URL is the gateway root
(for example `https://host/`). Direct Vercel AI SDK calls append `/v1` and use
the provider-qualified model ID. Agent calls use `pi-native` transport at the
root URL, selecting the same provider and model while retaining client catalog
metadata. Supply the provider separately; model IDs can include that provider prefix.
The gateway owns the upstream credentials; its bearer token authenticates both paths.

The gateway currently drops `response_format` when translating compatible API
requests. JSON-schema enforcement is therefore a gateway limitation; direct
text generation and tool-result round trips work through the compatible API.

Never bake credentials into the image or commit this environment file.
Docker administrators can inspect container environment variables.

The container deployment requires `LANGFUSE_BASE_URL`, `LANGFUSE_PUBLIC_KEY`, and
`LANGFUSE_SECRET_KEY` (with `LANGFUSE_TRACING_ENVIRONMENT` defaulting to
`production`; `--dry-run` overrides the tracing environment to `dry-run`). When
all three Langfuse credential variables are unset during local CLI runs or
tests, tracing is a no-op; setting only a subset fails fast.

Place the Google service-account JSON at the configured absolute host path.
Its parent directories must be traversable and the file readable by container
UID/GID 1000. For example, use root ownership, group 1000, directory mode 0750,
and file mode 0640; do not make the private key world-readable. Compose refuses
to create a missing source file, and mounts it read-only at
`/etc/linkus-dinkus/secrets/google-service-account.json`.
Share the spreadsheet with the service account's email as an editor.
The spreadsheet ID and named ranges (`notificationTrigger`, `runFrequency`,
`urls`, `lastCheckDateTime`) are configured in `src/config.ts`; provision those
ranges and check that ID before deployment. A different ID currently requires
changing that configuration and building an image. Retain the existing spacer
row and saved-job layout in the sheet.

## Start and inspect

From this repository's root (the location of `compose.yml`):

```sh
docker compose --env-file /etc/linkus-dinkus/container.env pull
docker compose --env-file /etc/linkus-dinkus/container.env up -d
docker compose logs --follow --tail=100 linkus
```

On startup, the service waits 5 minutes before activating the schedule written
to `/var/lib/linkus-dinkus/schedule.json` (pass `--start-immediately` to run an
initial run immediately unless paused). Every process writes to
container stdout/stderr, so `docker compose logs` shows the full output. The
most recent page watch's output is also written to
`/var/lib/linkus-dinkus/page-watch.log` for Telegram failure and page-incident
notifications.

The Compose-managed `state` volume mounts the user's entire home at
`/var/lib/linkus-dinkus`. It preserves snapshots, generated extractors, bookmark
state, and saved schedules across upgrades. A new named volume inherits
the image directory's UID/GID 1000 and mode 0700. If replacing it with a bind
mount or restoring a backup, provision that ownership and permissions first.
Do not share the volume between independent deployments/users. Use distinct
Compose project names (`-p`) for separate deployments. Never use `down -v` unless
you deliberately want to erase all persistent state. Stop the service before
backing up/restoring the volume for a consistent snapshot.

To update, repeat `pull` and `up -d`. Environment changes require container
recreation (`up -d --force-recreate`).
To build locally without credentials:

```sh
docker build --pull \
  --build-arg OMP_VERSION="$(npm view @oh-my-pi/pi-coding-agent version)" \
  -t linkus-dinkus:local .
LINKUS_IMAGE=linkus-dinkus:local docker compose \
  --env-file /etc/linkus-dinkus/container.env up -d
```

Local shell launchers share `bin/runtime-env`, which adds the installed
`~/.local/share/pnpm/bin` directory to PATH before invoking dependencies.
The container uses its installed `/usr/local/bin` runtimes; local runs
also include the existing Homebrew runtime directory through that shared setup.

## GitHub-built images

`.github/workflows/ci.yml` builds on pull requests, pushes to `main`,
`v*` tags, and manual dispatch. Every build loads the image and checks installed
runtimes, the TypeScript loader, the Python service module, and application-user
access before publication. Pull requests never run the `publish` job or request
package-write permission. Other events publish
`ghcr.io/<repository>:sha-<full-commit-sha>`; `main` additionally publishes
`latest`, and version tags publish their exact tag. A manual run on another
branch publishes only its commit tag. BuildKit layers are cached through GitHub
Actions, and `GITHUB_TOKEN` is passed as a BuildKit secret (`github_token`) so
`camoufox fetch` authenticates its GitHub API requests. Only the `publish` job
uses `GITHUB_TOKEN` with `packages: write`; no provider, Telegram, or Google
credentials are needed for builds.

For a private GHCR package, authenticate Docker with a token allowed to read that
package before pulling. Public deployments require making the package public
in GitHub's package settings. Repository administrators must allow Actions to
publish packages. Runtime validation against real integrations still requires
the private configuration above; CI's smoke check does not call external
services.

The browser CLI is installed from `camoufox-cli`, with `uv sync --prerelease=allow`
and `camoufox fetch` selecting the current Camoufox release and its paired
browser. Spreadsheet MCP is pinned with `SPREADSHEET_MCP_REVISION` and uses its
committed frozen lockfile.
