import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { extractPageLogExcerpt, RunHistoryStore } from "../src/page-watch/run-history.ts";

const MIGRATE_BIN = resolve(import.meta.dirname, "..", "bin", "migrate-db");

test("RunHistoryStore fails fatally on missing or unmigrated database", () => {
  const dir = mkdtempSync(join(tmpdir(), "linkus-run-history-unmigrated-"));
  try {
    const dbPath = join(dir, "page-watch.sqlite");
    assert.throws(() => new RunHistoryStore(dbPath), /does not exist/);

    const emptyDb = new DatabaseSync(dbPath);
    emptyDb.close();
    assert.throws(() => new RunHistoryStore(dbPath), /schema version mismatch/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("RunHistoryStore persists runs, page checks, and LLM calls", () => {
  const dir = mkdtempSync(join(tmpdir(), "linkus-run-history-"));
  try {
    const dbPath = join(dir, "page-watch.sqlite");
    execFileSync(MIGRATE_BIN, [dbPath]);
    const store = new RunHistoryStore(dbPath);

    store.ensureRun("run-1", "2026-12-03T10:00:00.000Z");
    store.recordRunTraceUrl("run-1", "https://langfuse.example/project/proj-1/traces/trace-1");
    store.recordPageCheck({
      runId: "run-1",
      url: "https://example.com/careers",
      slug: "example-com-careers",
      organizationName: "Example Corp",
      startedAt: "2026-12-03T10:00:01.000Z",
      finishedAt: "2026-12-03T10:00:04.000Z",
      durationMs: 3000,
      attempts: 2,
      outcome: "failed",
      judgmentState: null,
      consecutiveFailures: 6,
      incidentActive: true,
      errorMessage: "Timed out waiting for selector",
      errorStack: "Error: Timed out\n    at watchUrl (watch-urls.ts:10:5)",
      logExcerpt: "2026-12-03 example-com-careers timeout",
    });
    store.recordLlmCall({
      runId: "run-1",
      pageSlug: "example-com-careers",
      purpose: "judge",
      model: "test-model",
      inputTokens: 120,
      outputTokens: 45,
      durationMs: 850,
      createdAt: "2026-12-03T10:00:05.000Z",
    });
    store.updateRunSummary({
      runId: "run-1",
      pageCount: 1,
      succeededCount: 0,
      failedCount: 1,
      changedCount: 0,
    });
    store.close();

    const reader = new DatabaseSync(dbPath);
    const run = reader.prepare("SELECT * FROM runs WHERE id = ?").get("run-1") as Record<
      string,
      unknown
    >;
    assert.equal(run.page_count, 1);
    assert.equal(run.failed_count, 1);
    assert.equal(run.trace_url, "https://langfuse.example/project/proj-1/traces/trace-1");

    const check = reader
      .prepare("SELECT * FROM page_checks WHERE run_id = ?")
      .get("run-1") as Record<string, unknown>;
    assert.equal(check.slug, "example-com-careers");
    assert.equal(check.incident_active, 1);
    assert.equal(check.error_message, "Timed out waiting for selector");
    assert.match(String(check.error_stack), /watch-urls\.ts/);

    const llm = reader.prepare("SELECT * FROM llm_calls WHERE run_id = ?").get("run-1") as Record<
      string,
      unknown
    >;
    assert.equal(llm.purpose, "judge");
    assert.equal(llm.input_tokens, 120);
    assert.equal(llm.output_tokens, 45);

    reader
      .prepare(
        "INSERT INTO paused_pages (slug, url, organization_name, paused_at) VALUES (?, ?, ?, ?)",
      )
      .run(
        "example-com-careers",
        "https://example.com/careers",
        "Example Corp",
        "2026-12-03T11:00:00.000Z",
      );
    reader.close();

    const pausedReader = new RunHistoryStore(dbPath);
    assert.deepEqual([...pausedReader.listPausedPageSlugs()], ["example-com-careers"]);
    pausedReader.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("extractPageLogExcerpt filters lines by site needle and strips ANSI", () => {
  const dir = mkdtempSync(join(tmpdir(), "linkus-log-excerpt-"));
  try {
    const logPath = join(dir, "page-watch.log");
    writeFileSync(
      logPath,
      [
        "\u001B[32minfo\u001B[0m other-site started",
        "\u001B[31merror\u001B[0m acme-careers failed to fetch",
        "warn acme-careers retrying",
      ].join("\n"),
      "utf8",
    );

    const excerpt = extractPageLogExcerpt(logPath, "acme-careers");
    assert.equal(excerpt, "error acme-careers failed to fetch\nwarn acme-careers retrying");
    assert.equal(extractPageLogExcerpt(logPath, "missing-site"), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
