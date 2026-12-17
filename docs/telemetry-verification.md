# Telemetry Verification

Verify Langfuse v4 trace and score rendering in the `dry-run` environment before shipping telemetry changes so production traces stay unpolluted.

## 1. Emit a dry-run trace

Execute a dry-run Run (or a targeted dry-run script with `LANGFUSE_TRACING_ENVIRONMENT=dry-run`):

```bash
set -a; source .env; set +a
LANGFUSE_TRACING_ENVIRONMENT=dry-run bin/run-page-watch --dry-run
```

## 2. Inspect observations and scores via `langfuse`

List recent `dry-run` observations and find the latest trace ID:

```bash
langfuse --env .env api observations list \
  --environment dry-run \
  --limit 20 \
  --fields core,basic,io,metadata,model,usage \
  --json
```

Inspect all observations in that trace (including `DEBUG` spans and child `omp` `AGENT` spans):

```bash
langfuse --env .env api observations list \
  --trace-id <traceId> \
  --all \
  --fields core,basic,io,metadata,model,usage \
  --json
```

Verify emitted scores for the trace:

```bash
langfuse --env .env api scores list \
  --trace-id <traceId> \
  --json
```

## What to verify in the output

- **Hierarchy & types**: root `run` (`SPAN`), `load-configuration` (`RETRIEVER`), `google-sheets:*` (`TOOL`, `DEBUG`), `check-page` (`CHAIN`), `capture-snapshot` (`RETRIEVER`, `DEBUG`), `extract-snapshot`/`compare-snapshots`/`record-page-result` (`TOOL`, `DEBUG`), `judge-change` (`EVALUATOR`) → `decide` (`GENERATION`), and `omp` runs (`AGENT` directly under `check-page` / `deliver-job-updates` with non-null `input`/`output`).
- **Levels & status messages**: handled unresolved pages and failures carry `WARNING` or `ERROR` with a non-empty `statusMessage`.
- **Metadata propagation**: child observations (`judge-change`, `decide`, `omp`) carry top-level `organization` / `url` (and `dryRun`) in `metadata`.
- **Judge & scores**: `judge-change` `input` has full raw `{ organization, url, notificationTrigger, diff }`, `decide` has `model` + `modelParameters`, and `change-match`, `extraction-failure`, `change-judgment` / `zero-job-judgment` / `bookmark-interest` scores appear under `dry-run`.
