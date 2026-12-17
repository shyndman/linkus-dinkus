/**
 * TypeScript writer for the shared Linkus Dinkus SQLite run-history database
 * (`snapshots/page-watch.sqlite`).
 *
 * The Python supervisor (`service/linkus_service.py`) creates the parent `runs`
 * row and passes its UUID via `PAGE_WATCH_RUN_ID`. During the run, this module
 * appends `page_checks` and `llm_calls` rows and updates the run's aggregate
 * page counts. Schema evolution is driven by numbered `.sql` files in
 * `migrations/` tracked via SQLite's `PRAGMA user_version`.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { errorDetail, logger } from "../logger.ts";
import { DEFAULT_SNAPSHOTS_ROOT, PROJECT_ROOT } from "../runtime.ts";

const RUN_HISTORY_FILENAME = "page-watch.sqlite";
const RUN_ID_ENVIRONMENT_VARIABLE = "PAGE_WATCH_RUN_ID";
const DEFAULT_RUN_HISTORY_PATH = join(DEFAULT_SNAPSHOTS_ROOT, RUN_HISTORY_FILENAME);
const MIGRATIONS_DIRECTORY = join(PROJECT_ROOT, "migrations");

const SQLITE_BUSY_TIMEOUT_MS = 5_000;
const PAGE_LOG_EXCERPT_LIMIT_BYTES = 8 * 1024;
// oxlint-disable-next-line no-control-regex -- intentionally stripping ANSI escape sequences from log excerpts
const ANSI_ESCAPE_PATTERN = /\u001B\[[0-9;]*[A-Za-z]/g;
const MIGRATION_FILENAME_PATTERN = /^(\d+)_.*\.sql$/;

/** Outcome of checking one employer's career page during a Run. */
export type PageCheckOutcome = "unchanged" | "changed" | "initial" | "failed";

/** Logical purpose of an LLM invocation recorded for metrics and dashboard breakdowns. */
export type LlmCallPurpose = "schedule" | "extractor" | "judge" | "zero-job-inspection";

/** Persisted record of a single Page check within a Run. */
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

/** Persisted record of a single LLM call made during a Run. */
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

/** Aggregate page counts written to the parent `runs` row when page checks finish. */
export type RunSummaryUpdate = Readonly<{
  runId: string;
  pageCount: number;
  succeededCount: number;
  failedCount: number;
  changedCount: number;
}>;

function latestSchemaVersion(migrationsDir: string): number {
  let latest = 0;
  for (const filename of readdirSync(migrationsDir)) {
    const match = MIGRATION_FILENAME_PATTERN.exec(filename);
    if (!match) {
      continue;
    }

    const version = Number.parseInt(match[1], 10);
    if (version > latest) {
      latest = version;
    }
  }

  if (latest === 0) {
    throw new Error(`No SQL migration files found in ${migrationsDir}`);
  }
  return latest;
}

function verifySchemaVersion(
  database: DatabaseSync,
  databasePath: string,
  expectedVersion: number,
): void {
  const versionRow = database.prepare("PRAGMA user_version").get() as { user_version: number };
  const currentVersion = versionRow.user_version;

  if (currentVersion !== expectedVersion) {
    throw new Error(
      `Run-history database schema version mismatch at ${databasePath}: found ${currentVersion}, expected ${expectedVersion}. Run bin/migrate-db.`,
    );
  }
}

/** Reads lines matching `siteNeedle` from `PAGE_WATCH_LOG_FILE`, stripping ANSI escape sequences. */
export function readPageLogExcerpt(siteNeedle: string): string | null {
  return extractPageLogExcerpt(process.env.PAGE_WATCH_LOG_FILE, siteNeedle);
}

export function extractPageLogExcerpt(
  logFilePath: string | undefined,
  siteNeedle: string,
): string | null {
  if (!logFilePath) {
    return null;
  }

  try {
    const raw = readFileSync(logFilePath, "utf8").replaceAll(ANSI_ESCAPE_PATTERN, "");
    const matchingLines = raw.split("\n").filter((line) => line.includes(siteNeedle));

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

  constructor(
    databasePath: string = DEFAULT_RUN_HISTORY_PATH,
    migrationsDir: string = MIGRATIONS_DIRECTORY,
  ) {
    if (!existsSync(databasePath)) {
      throw new Error(
        `Run-history database does not exist at ${databasePath}. Run bin/migrate-db first.`,
      );
    }

    const expectedVersion = latestSchemaVersion(migrationsDir);
    this.database = new DatabaseSync(databasePath);
    this.database.exec(`PRAGMA journal_mode = WAL;`);
    this.database.exec(`PRAGMA foreign_keys = ON;`);
    this.database.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS};`);
    verifySchemaVersion(this.database, databasePath, expectedVersion);
  }

  ensureRun(runId: string, startedAt: string = new Date().toISOString()): void {
    const statement = this.database.prepare(
      `INSERT OR IGNORE INTO runs (id, started_at, status) VALUES (?, ?, 'running')`,
    );
    statement.run(runId, startedAt);
  }

  recordRunTraceUrl(runId: string, traceUrl: string): void {
    this.ensureRun(runId);

    const statement = this.database.prepare(`UPDATE runs SET trace_url = ? WHERE id = ?`);
    statement.run(traceUrl, runId);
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

  listPausedPageSlugs(): ReadonlySet<string> {
    const rows = this.database.prepare("SELECT slug FROM paused_pages").all() as Array<{
      slug: string;
    }>;
    return new Set(rows.map((row) => row.slug));
  }

  close(): void {
    this.database.close();
  }
}

let sharedStore: RunHistoryStore | null = null;

function getSharedRunHistoryStore(): RunHistoryStore {
  if (sharedStore === null) {
    sharedStore = new RunHistoryStore();
  }

  return sharedStore;
}

function activeRunId(): string | null {
  const runId = process.env[RUN_ID_ENVIRONMENT_VARIABLE]?.trim();
  return runId ? runId : null;
}

export function readPausedPageSlugs(): ReadonlySet<string> {
  return getSharedRunHistoryStore().listPausedPageSlugs();
}

export function recordPageCheckBestEffort(entry: Omit<PageCheckHistoryEntry, "runId">): void {
  const runId = activeRunId();
  if (runId === null) {
    return;
  }

  try {
    getSharedRunHistoryStore().recordPageCheck({ ...entry, runId });
  } catch (error: unknown) {
    logger.warn("could not record page check in run history.", {
      url: entry.url,
      error: errorDetail(error),
    });
  }
}

export function recordRunTraceUrlBestEffort(traceUrl: string): void {
  const runId = activeRunId();
  if (runId === null) {
    return;
  }

  try {
    getSharedRunHistoryStore().recordRunTraceUrl(runId, traceUrl);
  } catch (error: unknown) {
    logger.warn("could not record trace URL in run history.", {
      error: errorDetail(error),
    });
  }
}

export function updateRunSummaryBestEffort(summary: Omit<RunSummaryUpdate, "runId">): void {
  const runId = activeRunId();
  if (runId === null) {
    return;
  }

  try {
    getSharedRunHistoryStore().updateRunSummary({ ...summary, runId });
  } catch (error: unknown) {
    logger.warn("could not update run summary in run history.", {
      error: errorDetail(error),
    });
  }
}

export function recordLlmCallBestEffort(
  entry: Omit<LlmCallHistoryEntry, "runId" | "createdAt">,
): void {
  const runId = activeRunId();
  if (runId === null) {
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
