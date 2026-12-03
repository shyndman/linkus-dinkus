import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { errorDetail, logger } from "../logger.ts";
import { DEFAULT_SNAPSHOTS_ROOT } from "../runtime.ts";

export const RUN_HISTORY_FILENAME = "page-watch.sqlite";
export const RUN_ID_ENVIRONMENT_VARIABLE = "PAGE_WATCH_RUN_ID";
export const DEFAULT_RUN_HISTORY_PATH = join(DEFAULT_SNAPSHOTS_ROOT, RUN_HISTORY_FILENAME);

const SQLITE_BUSY_TIMEOUT_MS = 5_000;
const PAGE_LOG_EXCERPT_LIMIT_BYTES = 8 * 1024;
const ANSI_ESCAPE_PATTERN = /\u001B\[[0-9;]*[A-Za-z]/g;

export type PageCheckOutcome = "unchanged" | "changed" | "initial" | "failed";

export type LlmCallPurpose =
  | "schedule"
  | "extractor"
  | "judge"
  | "zero-job-inspection"
  | "wrap-up";

export type PageCheckHistoryEntry = Readonly<{
  runId: string;
  url: string;
  slug: string;
  organizationName: string | null;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  attempts: number;
  outcome: PageCheckOutcome;
  judgmentState: string | null;
  consecutiveFailures: number;
  incidentActive: boolean;
  errorMessage: string | null;
  errorStack: string | null;
  logExcerpt: string | null;
}>;

export type LlmCallHistoryEntry = Readonly<{
  runId: string;
  pageSlug: string | null;
  purpose: LlmCallPurpose;
  model: string;
  inputTokens: number;
  outputTokens: number;
  durationMs: number;
  createdAt: string;
}>;

export type RunSummaryUpdate = Readonly<{
  runId: string;
  pageCount: number;
  succeededCount: number;
  failedCount: number;
  changedCount: number;
}>;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  duration_ms INTEGER,
  status TEXT NOT NULL,
  exit_status INTEGER,
  page_count INTEGER NOT NULL DEFAULT 0,
  succeeded_count INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0,
  changed_count INTEGER NOT NULL DEFAULT 0,
  log_tail TEXT
);

CREATE TABLE IF NOT EXISTS page_checks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  url TEXT NOT NULL,
  slug TEXT NOT NULL,
  organization_name TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT NOT NULL,
  duration_ms INTEGER NOT NULL,
  attempts INTEGER NOT NULL,
  outcome TEXT NOT NULL,
  judgment_state TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  incident_active INTEGER NOT NULL DEFAULT 0,
  error_message TEXT,
  error_stack TEXT,
  log_excerpt TEXT
);

CREATE TABLE IF NOT EXISTS llm_calls (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  page_slug TEXT,
  purpose TEXT NOT NULL,
  model TEXT NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_runs_started_at ON runs(started_at DESC);
CREATE INDEX IF NOT EXISTS idx_page_checks_run_id ON page_checks(run_id);
CREATE INDEX IF NOT EXISTS idx_page_checks_slug_finished ON page_checks(slug, finished_at DESC);
CREATE INDEX IF NOT EXISTS idx_llm_calls_run_id ON llm_calls(run_id);
`;

export function extractPageLogExcerpt(
  logFilePath: string | undefined,
  siteNeedle: string,
): string | null {
  if (!logFilePath) {
    return null;
  }

  try {
    const raw = readFileSync(logFilePath, "utf8").replaceAll(ANSI_ESCAPE_PATTERN, "");
    const matchingLines = raw
      .split("\n")
      .filter((line) => line.includes(siteNeedle));

    if (matchingLines.length === 0) {
      return null;
    }

    const joined = matchingLines.join("\n");
    if (Buffer.byteLength(joined, "utf8") <= PAGE_LOG_EXCERPT_LIMIT_BYTES) {
      return joined;
    }

    return joined.slice(-PAGE_LOG_EXCERPT_LIMIT_BYTES);
  } catch (error: unknown) {
    logger.debug("could not read per-page log excerpt.", {
      logFilePath,
      error: errorDetail(error),
    });
    return null;
  }
}

export class RunHistoryStore {
  private readonly database: DatabaseSync;

  constructor(databasePath: string = DEFAULT_RUN_HISTORY_PATH) {
    mkdirSync(dirname(databasePath), { recursive: true });

    this.database = new DatabaseSync(databasePath);
    this.database.exec(`PRAGMA journal_mode = WAL;`);
    this.database.exec(`PRAGMA foreign_keys = ON;`);
    this.database.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS};`);
    this.database.exec(SCHEMA_SQL);
  }

  ensureRun(runId: string, startedAt: string = new Date().toISOString()): void {
    const statement = this.database.prepare(
      `INSERT OR IGNORE INTO runs (id, started_at, status) VALUES (?, ?, 'running')`,
    );
    statement.run(runId, startedAt);
  }

  updateRunSummary(summary: RunSummaryUpdate): void {
    this.ensureRun(summary.runId);

    const statement = this.database.prepare(
      `UPDATE runs
       SET page_count = ?, succeeded_count = ?, failed_count = ?, changed_count = ?
       WHERE id = ?`,
    );
    statement.run(
      summary.pageCount,
      summary.succeededCount,
      summary.failedCount,
      summary.changedCount,
      summary.runId,
    );
  }

  recordPageCheck(entry: PageCheckHistoryEntry): void {
    this.ensureRun(entry.runId, entry.startedAt);

    const statement = this.database.prepare(
      `INSERT INTO page_checks (
        run_id, url, slug, organization_name, started_at, finished_at,
        duration_ms, attempts, outcome, judgment_state,
        consecutive_failures, incident_active,
        error_message, error_stack, log_excerpt
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    statement.run(
      entry.runId,
      entry.url,
      entry.slug,
      entry.organizationName,
      entry.startedAt,
      entry.finishedAt,
      entry.durationMs,
      entry.attempts,
      entry.outcome,
      entry.judgmentState,
      entry.consecutiveFailures,
      entry.incidentActive ? 1 : 0,
      entry.errorMessage,
      entry.errorStack,
      entry.logExcerpt,
    );
  }

  recordLlmCall(entry: LlmCallHistoryEntry): void {
    this.ensureRun(entry.runId, entry.createdAt);

    const statement = this.database.prepare(
      `INSERT INTO llm_calls (
        run_id, page_slug, purpose, model,
        input_tokens, output_tokens, duration_ms, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    statement.run(
      entry.runId,
      entry.pageSlug,
      entry.purpose,
      entry.model,
      entry.inputTokens,
      entry.outputTokens,
      entry.durationMs,
      entry.createdAt,
    );
  }

  close(): void {
    this.database.close();
  }
}

let sharedStore: RunHistoryStore | null = null;

export function getSharedRunHistoryStore(): RunHistoryStore {
  if (sharedStore === null) {
    sharedStore = new RunHistoryStore();
  }

  return sharedStore;
}

export function recordLlmCallBestEffort(entry: Omit<LlmCallHistoryEntry, "runId" | "createdAt">): void {
  const runId = process.env[RUN_ID_ENVIRONMENT_VARIABLE]?.trim();
  if (!runId) {
    return;
  }

  try {
    getSharedRunHistoryStore().recordLlmCall({
      ...entry,
      runId,
      createdAt: new Date().toISOString(),
    });
  } catch (error: unknown) {
    logger.warn("could not record LLM usage in run history.", {
      purpose: entry.purpose,
      model: entry.model,
      error: errorDetail(error),
    });
  }
}
