"""SQLite run-history store shared between the Python supervisor and TypeScript page-watch runs.

The database lives at `snapshots/page-watch.sqlite` in WAL mode so the Python
supervisor and dashboard can read concurrently while the Node/TypeScript
page-watch child process appends `page_checks` and `llm_calls` rows.

Schema evolution is managed by numbered `.sql` files in `migrations/` (for
example `0001_initial.sql`), applied in ascending order and tracked via
SQLite's built-in `PRAGMA user_version`.
"""

import datetime as dt
import sqlite3
from collections.abc import Generator
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

import structlog

from migrate_db import DEFAULT_MIGRATIONS_DIR, latest_schema_version

log: structlog.stdlib.BoundLogger = structlog.stdlib.get_logger()

RUN_HISTORY_FILENAME = "page-watch.sqlite"
DEFAULT_RETENTION_DAYS = 30
SQLITE_BUSY_TIMEOUT_MS = 5_000
DEFAULT_RECENT_RUNS_LIMIT = 25
DEFAULT_PAGE_HISTORY_LIMIT = 30

type RunStatus = Literal["running", "succeeded", "failed", "timed_out"]
type PageCheckOutcome = Literal["unchanged", "changed", "initial", "failed"]


@dataclass(frozen=True)
class RunRecord:
  """One execution of page-watching across all configured career pages."""

  id: str
  started_at: str
  finished_at: str | None
  duration_ms: int | None
  status: RunStatus
  exit_status: int | None
  page_count: int
  succeeded_count: int
  failed_count: int
  changed_count: int
  log_tail: str | None
  trace_url: str | None = None
  llm_input_tokens: int = 0
  llm_output_tokens: int = 0
  llm_call_count: int = 0


@dataclass(frozen=True)
class PageCheckRecord:
  """Result of checking one employer's career page during a Run, including retries."""

  id: int
  run_id: str
  url: str
  slug: str
  organization_name: str | None
  started_at: str
  finished_at: str
  duration_ms: int
  attempts: int
  outcome: PageCheckOutcome
  judgment_state: str | None
  consecutive_failures: int
  incident_active: bool
  error_message: str | None
  error_stack: str | None
  log_excerpt: str | None


@dataclass(frozen=True)
class SupervisorPauseState:
  """Persisted global pause state for scheduled supervisor Runs."""

  paused: bool
  paused_at: str | None


@dataclass(frozen=True)
class PageSummary:
  """Latest status of a watched career page, aggregated across historical Page checks."""

  slug: str
  url: str
  organization_name: str | None
  latest_outcome: PageCheckOutcome | None
  consecutive_failures: int
  incident_active: bool
  last_checked_at: str | None
  last_duration_ms: int | None
  last_success_at: str | None
  last_error_message: str | None
  paused: bool
  paused_at: str | None


@dataclass(frozen=True)
class LlmCallRecord:
  """One LLM invocation recorded during a Run (direct AI SDK call or omp agent)."""

  id: int
  run_id: str
  page_slug: str | None
  purpose: str
  model: str
  input_tokens: int
  output_tokens: int
  duration_ms: int
  created_at: str


@dataclass(frozen=True)
class LlmUsageSummary:
  """Per-(purpose, model) rollup of LLM calls shown on the Run detail page."""

  purpose: str
  model: str
  call_count: int
  input_tokens: int
  output_tokens: int
  total_duration_ms: int


def _row_to_run(row: sqlite3.Row) -> RunRecord:
  keys = row.keys()
  return RunRecord(
    id=str(row["id"]),
    started_at=str(row["started_at"]),
    finished_at=str(row["finished_at"]) if row["finished_at"] is not None else None,
    duration_ms=int(row["duration_ms"]) if row["duration_ms"] is not None else None,
    status=row["status"],
    exit_status=int(row["exit_status"]) if row["exit_status"] is not None else None,
    page_count=int(row["page_count"]),
    succeeded_count=int(row["succeeded_count"]),
    failed_count=int(row["failed_count"]),
    changed_count=int(row["changed_count"]),
    log_tail=str(row["log_tail"]) if row["log_tail"] is not None else None,
    trace_url=str(row["trace_url"]) if "trace_url" in keys and row["trace_url"] is not None else None,
    llm_input_tokens=int(row["llm_input_tokens"]) if "llm_input_tokens" in keys else 0,
    llm_output_tokens=int(row["llm_output_tokens"]) if "llm_output_tokens" in keys else 0,
    llm_call_count=int(row["llm_call_count"]) if "llm_call_count" in keys else 0,
  )


def _row_to_page_check(row: sqlite3.Row) -> PageCheckRecord:
  return PageCheckRecord(
    id=int(row["id"]),
    run_id=str(row["run_id"]),
    url=str(row["url"]),
    slug=str(row["slug"]),
    organization_name=str(row["organization_name"]) if row["organization_name"] is not None else None,
    started_at=str(row["started_at"]),
    finished_at=str(row["finished_at"]),
    duration_ms=int(row["duration_ms"]),
    attempts=int(row["attempts"]),
    outcome=row["outcome"],
    judgment_state=str(row["judgment_state"]) if row["judgment_state"] is not None else None,
    consecutive_failures=int(row["consecutive_failures"]),
    incident_active=bool(row["incident_active"]),
    error_message=str(row["error_message"]) if row["error_message"] is not None else None,
    error_stack=str(row["error_stack"]) if row["error_stack"] is not None else None,
    log_excerpt=str(row["log_excerpt"]) if row["log_excerpt"] is not None else None,
  )


def _row_to_llm_call(row: sqlite3.Row) -> LlmCallRecord:
  return LlmCallRecord(
    id=int(row["id"]),
    run_id=str(row["run_id"]),
    page_slug=str(row["page_slug"]) if row["page_slug"] is not None else None,
    purpose=str(row["purpose"]),
    model=str(row["model"]),
    input_tokens=int(row["input_tokens"]),
    output_tokens=int(row["output_tokens"]),
    duration_ms=int(row["duration_ms"]),
    created_at=str(row["created_at"]),
  )


def _row_to_page_summary(row: sqlite3.Row) -> PageSummary:
  return PageSummary(
    slug=str(row["slug"]),
    url=str(row["url"]),
    organization_name=str(row["organization_name"]) if row["organization_name"] is not None else None,
    latest_outcome=row["latest_outcome"],
    consecutive_failures=int(row["consecutive_failures"]),
    incident_active=bool(row["incident_active"]),
    last_checked_at=str(row["last_checked_at"]) if row["last_checked_at"] is not None else None,
    last_duration_ms=int(row["last_duration_ms"]) if row["last_duration_ms"] is not None else None,
    last_success_at=str(row["last_success_at"]) if row["last_success_at"] is not None else None,
    last_error_message=str(row["last_error_message"]) if row["last_error_message"] is not None else None,
    paused=row["paused_at"] is not None,
    paused_at=str(row["paused_at"]) if row["paused_at"] is not None else None,
  )


_PAGE_SUMMARIES_QUERY = """
WITH latest AS (
    SELECT *,
           ROW_NUMBER() OVER (PARTITION BY slug ORDER BY finished_at DESC, id DESC) AS rn
    FROM page_checks
),
last_ok AS (
    SELECT slug, MAX(finished_at) AS last_success_at
    FROM page_checks
    WHERE outcome != 'failed'
    GROUP BY slug
),
combined AS (
    SELECT
        l.slug,
        l.url,
        l.organization_name,
        l.outcome AS latest_outcome,
        l.consecutive_failures,
        l.incident_active,
        l.finished_at AS last_checked_at,
        l.duration_ms AS last_duration_ms,
        ok.last_success_at,
        l.error_message AS last_error_message,
        pp.paused_at AS paused_at
    FROM latest l
    LEFT JOIN last_ok ok ON ok.slug = l.slug
    LEFT JOIN paused_pages pp ON pp.slug = l.slug
    WHERE l.rn = 1
    UNION ALL
    SELECT
        pp.slug,
        pp.url,
        pp.organization_name,
        NULL AS latest_outcome,
        0 AS consecutive_failures,
        0 AS incident_active,
        NULL AS last_checked_at,
        NULL AS last_duration_ms,
        NULL AS last_success_at,
        NULL AS last_error_message,
        pp.paused_at AS paused_at
    FROM paused_pages pp
    WHERE NOT EXISTS (SELECT 1 FROM latest l WHERE l.slug = pp.slug)
)
SELECT *
FROM combined
ORDER BY incident_active DESC, consecutive_failures DESC, COALESCE(organization_name, slug) ASC
"""


class HistoryStore:
  """Manages SQLite persistence and retention for page-watch Runs and Page checks.

  Expects `bin/migrate-db` to have already migrated the database; raises
  `RuntimeError` on startup if `PRAGMA user_version` does not match the
  latest migration version.
  """

  def __init__(self, database_path: Path, migrations_dir: Path = DEFAULT_MIGRATIONS_DIR) -> None:
    self.database_path: Path = database_path
    self.expected_schema_version: int = latest_schema_version(migrations_dir)
    self._verify_schema_version()

  @contextmanager
  def _connect(self) -> Generator[sqlite3.Connection]:
    connection = sqlite3.connect(self.database_path, timeout=SQLITE_BUSY_TIMEOUT_MS / 1000)
    connection.row_factory = sqlite3.Row
    _ = connection.execute("PRAGMA journal_mode = WAL;")
    _ = connection.execute("PRAGMA foreign_keys = ON;")
    try:
      with connection:
        yield connection
    finally:
      connection.close()

  def _verify_schema_version(self) -> None:
    if not self.database_path.exists():
      raise RuntimeError(
        f"Run-history database does not exist at {self.database_path}. Run bin/migrate-db first."
      )

    with self._connect() as connection:
      version_row = connection.execute("PRAGMA user_version").fetchone()
      current_version = int(version_row[0]) if version_row is not None else 0

    if current_version != self.expected_schema_version:
      raise RuntimeError(
        f"Run-history database schema version mismatch at {self.database_path}: "
        + f"found {current_version}, expected {self.expected_schema_version}. Run bin/migrate-db."
      )

  def start_run(self, run_id: str, started_at: str) -> None:
    with self._connect() as connection:
      _ = connection.execute(
        "INSERT OR IGNORE INTO runs (id, started_at, status) VALUES (?, ?, 'running')",
        (run_id, started_at),
      )
    log.debug("recorded run start in history store", run_id=run_id)

  def mark_interrupted_runs_failed(self) -> int:
    finished_at = dt.datetime.now(dt.UTC).isoformat()
    with self._connect() as connection:
      cursor = connection.execute(
        "UPDATE runs SET status = 'failed', finished_at = ? WHERE status = 'running'",
        (finished_at,),
      )
      updated = cursor.rowcount

    if updated > 0:
      log.warning("marked interrupted runs as failed on startup", interrupted_runs=updated)
    return updated

  def finish_run(
    self,
    run_id: str,
    finished_at: str,
    duration_ms: int,
    status: RunStatus,
    exit_status: int,
    log_tail: str | None,
  ) -> None:
    with self._connect() as connection:
      _ = connection.execute(
        """
                UPDATE runs
                SET
                    finished_at = ?,
                    duration_ms = ?,
                    status = ?,
                    exit_status = ?,
                    log_tail = ?,
                    page_count = CASE
                        WHEN page_count > 0 THEN page_count
                        ELSE (SELECT COUNT(*) FROM page_checks WHERE run_id = ?)
                    END,
                    succeeded_count = CASE
                        WHEN page_count > 0 THEN succeeded_count
                        ELSE (SELECT COUNT(*) FROM page_checks WHERE run_id = ? AND outcome != 'failed')
                    END,
                    failed_count = CASE
                        WHEN page_count > 0 THEN failed_count
                        ELSE (SELECT COUNT(*) FROM page_checks WHERE run_id = ? AND outcome = 'failed')
                    END,
                    changed_count = CASE
                        WHEN page_count > 0 THEN changed_count
                        ELSE (SELECT COUNT(*) FROM page_checks WHERE run_id = ? AND outcome = 'changed')
                    END
                WHERE id = ?
                """,
        (
          finished_at,
          duration_ms,
          status,
          exit_status,
          log_tail,
          run_id,
          run_id,
          run_id,
          run_id,
          run_id,
        ),
      )
    log.debug(
      "recorded run completion in history store", run_id=run_id, status=status, duration_ms=duration_ms
    )

  def prune_old_runs(self, retention_days: int = DEFAULT_RETENTION_DAYS) -> int:
    cutoff = (dt.datetime.now(dt.UTC) - dt.timedelta(days=retention_days)).isoformat()
    with self._connect() as connection:
      cursor = connection.execute("DELETE FROM runs WHERE started_at < ?", (cutoff,))
      deleted = cursor.rowcount

    if deleted > 0:
      log.info(
        "pruned expired runs from history store", deleted_runs=deleted, retention_days=retention_days
      )
    return deleted

  def list_recent_runs(self, limit: int = DEFAULT_RECENT_RUNS_LIMIT) -> list[RunRecord]:
    with self._connect() as connection:
      rows = connection.execute(
        """
                SELECT
                    r.*,
                    COALESCE(l.input_tokens, 0) AS llm_input_tokens,
                    COALESCE(l.output_tokens, 0) AS llm_output_tokens,
                    COALESCE(l.call_count, 0) AS llm_call_count
                FROM runs r
                LEFT JOIN (
                    SELECT
                        run_id,
                        SUM(input_tokens) AS input_tokens,
                        SUM(output_tokens) AS output_tokens,
                        COUNT(*) AS call_count
                    FROM llm_calls
                    GROUP BY run_id
                ) l ON l.run_id = r.id
                ORDER BY r.started_at DESC
                LIMIT ?
                """,
        (limit,),
      ).fetchall()
    return [_row_to_run(row) for row in rows]

  def get_run(self, run_id: str) -> tuple[RunRecord | None, list[PageCheckRecord], list[LlmCallRecord]]:
    with self._connect() as connection:
      run_row = connection.execute(
        """
                SELECT
                    r.*,
                    COALESCE(l.input_tokens, 0) AS llm_input_tokens,
                    COALESCE(l.output_tokens, 0) AS llm_output_tokens,
                    COALESCE(l.call_count, 0) AS llm_call_count
                FROM runs r
                LEFT JOIN (
                    SELECT
                        run_id,
                        SUM(input_tokens) AS input_tokens,
                        SUM(output_tokens) AS output_tokens,
                        COUNT(*) AS call_count
                    FROM llm_calls
                    GROUP BY run_id
                ) l ON l.run_id = r.id
                WHERE r.id = ?
                """,
        (run_id,),
      ).fetchone()
      if run_row is None:
        return None, [], []

      check_rows = connection.execute(
        "SELECT * FROM page_checks WHERE run_id = ? ORDER BY id ASC",
        (run_id,),
      ).fetchall()
      llm_rows = connection.execute(
        "SELECT * FROM llm_calls WHERE run_id = ? ORDER BY id ASC",
        (run_id,),
      ).fetchall()

    return (
      _row_to_run(run_row),
      [_row_to_page_check(row) for row in check_rows],
      [_row_to_llm_call(row) for row in llm_rows],
    )

  def get_adjacent_run_ids(self, run_id: str) -> tuple[str | None, str | None]:
    """Returns `(older_run_id, newer_run_id)` relative to `run_id` by start time."""
    with self._connect() as connection:
      target = connection.execute(
        "SELECT id, started_at FROM runs WHERE id = ?",
        (run_id,),
      ).fetchone()
      if target is None:
        return None, None

      started_at = str(target["started_at"])
      older = connection.execute(
        """
        SELECT id FROM runs
        WHERE (started_at < ?) OR (started_at = ? AND id < ?)
        ORDER BY started_at DESC, id DESC
        LIMIT 1
        """,
        (started_at, started_at, run_id),
      ).fetchone()
      newer = connection.execute(
        """
        SELECT id FROM runs
        WHERE (started_at > ?) OR (started_at = ? AND id > ?)
        ORDER BY started_at ASC, id ASC
        LIMIT 1
        """,
        (started_at, started_at, run_id),
      ).fetchone()

    return (
      str(older["id"]) if older is not None else None,
      str(newer["id"]) if newer is not None else None,
    )

  def summarize_llm_calls(self, llm_calls: list[LlmCallRecord]) -> list[LlmUsageSummary]:
    grouped: dict[tuple[str, str], list[LlmCallRecord]] = {}
    for call in llm_calls:
      grouped.setdefault((call.purpose, call.model), []).append(call)

    return [
      LlmUsageSummary(
        purpose=purpose,
        model=model,
        call_count=len(calls),
        input_tokens=sum(c.input_tokens for c in calls),
        output_tokens=sum(c.output_tokens for c in calls),
        total_duration_ms=sum(c.duration_ms for c in calls),
      )
      for (purpose, model), calls in sorted(grouped.items())
    ]

  def get_supervisor_paused(self) -> SupervisorPauseState:
    with self._connect() as connection:
      row = connection.execute("SELECT paused, paused_at FROM supervisor_state WHERE id = 1").fetchone()
    assert row is not None, "supervisor_state singleton row is missing"
    return SupervisorPauseState(
      paused=bool(row["paused"]),
      paused_at=str(row["paused_at"]) if row["paused_at"] is not None else None,
    )

  def set_supervisor_paused(self, paused: bool) -> str | None:
    paused_at = dt.datetime.now(dt.UTC).isoformat() if paused else None
    with self._connect() as connection:
      _ = connection.execute(
        "UPDATE supervisor_state SET paused = ?, paused_at = ? WHERE id = 1",
        (1 if paused else 0, paused_at),
      )
    log.info("updated supervisor pause state", paused=paused, paused_at=paused_at)
    return paused_at

  def list_paused_page_slugs(self) -> set[str]:
    with self._connect() as connection:
      rows = connection.execute("SELECT slug FROM paused_pages").fetchall()
    return {str(row["slug"]) for row in rows}

  def pause_page(self, slug: str, url: str, organization_name: str | None) -> None:
    paused_at = dt.datetime.now(dt.UTC).isoformat()
    with self._connect() as connection:
      _ = connection.execute(
        """
        INSERT INTO paused_pages (slug, url, organization_name, paused_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(slug) DO UPDATE SET
          url = excluded.url,
          organization_name = excluded.organization_name,
          paused_at = excluded.paused_at
        """,
        (slug, url, organization_name, paused_at),
      )
    log.info("paused watched page", slug=slug, paused_at=paused_at)

  def resume_page(self, slug: str) -> None:
    with self._connect() as connection:
      _ = connection.execute("DELETE FROM paused_pages WHERE slug = ?", (slug,))
    log.info("resumed watched page", slug=slug)

  def list_page_summaries(self) -> list[PageSummary]:
    with self._connect() as connection:
      rows = connection.execute(_PAGE_SUMMARIES_QUERY).fetchall()
    return [_row_to_page_summary(row) for row in rows]

  def get_page_history(
    self,
    slug: str,
    limit: int = DEFAULT_PAGE_HISTORY_LIMIT,
  ) -> tuple[PageSummary | None, list[PageCheckRecord]]:
    summaries = [s for s in self.list_page_summaries() if s.slug == slug]
    if not summaries:
      return None, []

    with self._connect() as connection:
      rows = connection.execute(
        "SELECT * FROM page_checks WHERE slug = ? ORDER BY finished_at DESC, id DESC LIMIT ?",
        (slug, limit),
      ).fetchall()
    return summaries[0], [_row_to_page_check(row) for row in rows]
