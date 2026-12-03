# The Model

All application LLM calls use `LLM_PROVIDER_URL`, `LLM_PROVIDER_API_TOKEN`, `LLM_PROVIDER_MODEL_PROVIDER`, and `LLM_PROVIDER_MODEL_ID`. The URL is the gateway root, such as `https://host/`. Direct AI SDK calls use its `/v1` API; agent calls use `pi-native` transport with the provider's client catalog metadata.

# Deployment

Deployed as the `linkus-dinkus` container on `omr-app-containers`. Logs are in Grafana Loki under `{host="omr-app-containers", container="linkus-dinkus"}`.

## Agent skills

### Issue tracker

Issues and specs live in GitHub Issues (`gh` CLI). See `docs/agents/issue-tracker.md`.

### Triage labels

Default canonical labels (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context (`GLOSSARY.md` + `docs/adr/` at the repo root). See `docs/agents/domain.md`.

