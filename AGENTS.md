# Commands

Use `Taskfile.yml` as the primary command interface (`task check`, `task test`, `task lint`, `task format`, `task typecheck`, `task run`).

# Deployment

Deployed as the `linkus-dinkus` container on `omr-app-containers`. Logs are in Grafana Loki under `{host="omr-app-containers", container="linkus-dinkus"}`.

## Agent skills

### Issue tracker

Issues and specs live in GitHub Issues (`gh` CLI). See `docs/agents/issue-tracker.md`.

### Triage labels

Default canonical labels (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context (`GLOSSARY.md` + `docs/adr/` at the repo root). See `docs/agents/domain.md`.

## Coding standards

Follow `CODING_STANDARDS.md`. Order functions in each file in inverted topological (caller-first) order so primary entry points sit near the top and single-file helpers sit toward the bottom.
