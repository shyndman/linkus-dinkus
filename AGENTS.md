**Commands**

Use `Taskfile.yml` as the primary command interface (`task check`, `task test`, `task lint`, `task format`, `task typecheck`, `task run`).

**Deployment**

Deployed as the `linkus-dinkus` container on `omr-app-containers`. Logs are in Grafana Loki under `{host="omr-app-containers", container="linkus-dinkus"}`.

**Tracing**

The .env FIFO contains langfuse environment variables which can be consumed by the Langfuse CLI.

**Issue tracker**

Issues and specs live in GitHub Issues (`ghx` CLI). See `docs/agents/issue-tracker.md`.

**Triage labels**

Default canonical labels (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

**Domain docs**

Single-context (`GLOSSARY.md` + `docs/adr/` at the repo root). See `docs/agents/domain.md`.

**Telemetry verification**

When modifying Langfuse telemetry, verify live `dry-run` trace and score rendering with the `langfuse` CLI using `docs/telemetry-verification.md`.
