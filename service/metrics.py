"""Unified metrics object backing Prometheus `/metrics`, the web dashboard, and structured logs.

`LinkusMetrics` owns a dedicated `prometheus_client.CollectorRegistry` so every
operational and LLM metric has one source of truth:
- Current-state gauges (active Page incidents, per-page consecutive failures,
  last Run status/timestamp) are hydrated from SQLite on startup and updated
  when each Run completes, removing stale `(slug, organization)` label sets.
- Counters and histograms (Runs, Page checks, durations, LLM calls/tokens/latency)
  are incremented on Run completion using standard Prometheus reset semantics.
- `snapshot()` feeds the dashboard overview cards; `record_run_finished()` returns
  `RunCompletionLogFields` for structured supervisor logs.
"""

import datetime as dt
from dataclasses import dataclass

import structlog
from prometheus_client import (
  CONTENT_TYPE_LATEST,
  CollectorRegistry,
  Counter,
  Gauge,
  Histogram,
  generate_latest,
)

from history_store import HistoryStore, LlmCallRecord, PageCheckRecord, PageSummary, RunRecord, RunStatus

log: structlog.stdlib.BoundLogger = structlog.stdlib.get_logger()

MILLISECONDS_PER_SECOND = 1_000.0
UNKNOWN_ORGANIZATION = "unknown"

RUN_DURATION_BUCKETS = (5.0, 15.0, 30.0, 60.0, 120.0, 300.0, 600.0, 1800.0, 3600.0)
PAGE_CHECK_DURATION_BUCKETS = (1.0, 3.0, 5.0, 10.0, 20.0, 30.0, 60.0, 120.0)
LLM_DURATION_BUCKETS = (0.5, 1.0, 2.0, 5.0, 10.0, 30.0, 60.0, 120.0)


@dataclass(frozen=True)
class MetricsSnapshot:
  """Point-in-time supervisor and LLM summary rendered on the dashboard overview."""

  run_in_progress: bool
  active_run_id: str | None
  active_run_started_at: str | None
  next_run_at: str | None
  last_run_id: str | None
  last_run_status: RunStatus | None
  last_run_finished_at: str | None
  last_run_duration_ms: int | None
  active_incident_count: int
  total_runs_recorded: int
  total_llm_input_tokens: int
  total_llm_output_tokens: int
  paused: bool
  paused_at: str | None
  startup_delay_until: str | None


@dataclass(frozen=True)
class RunCompletionLogFields:
  """Structured fields emitted to structlog when a page-watch Run finishes."""

  run_id: str
  status: RunStatus
  exit_status: int | None
  duration_seconds: float
  page_count: int
  succeeded_count: int
  failed_count: int
  changed_count: int
  active_incidents: int
  llm_calls: int
  llm_input_tokens: int
  llm_output_tokens: int

  def as_dict(self) -> dict[str, str | int | float | None]:
    return {
      "run_id": self.run_id,
      "status": self.status,
      "exit_status": self.exit_status,
      "duration_seconds": self.duration_seconds,
      "page_count": self.page_count,
      "succeeded_count": self.succeeded_count,
      "failed_count": self.failed_count,
      "changed_count": self.changed_count,
      "active_incidents": self.active_incidents,
      "llm_calls": self.llm_calls,
      "llm_input_tokens": self.llm_input_tokens,
      "llm_output_tokens": self.llm_output_tokens,
    }


def _iso_to_epoch(timestamp: str | None) -> float:
  if timestamp is None:
    return 0.0
  return dt.datetime.fromisoformat(timestamp).timestamp()


class LinkusMetrics:
  """Single source of truth for operational and LLM metrics across Prometheus, dashboard, and logs."""

  def __init__(self, registry: CollectorRegistry | None = None) -> None:
    self.registry: CollectorRegistry = registry or CollectorRegistry()

    self.run_in_progress: Gauge = Gauge(
      "linkus_run_in_progress",
      "1 when a page-watch Run is currently executing, 0 otherwise.",
      registry=self.registry,
    )
    self.paused: Gauge = Gauge(
      "linkus_paused",
      "1 when scheduled page-watch Runs are paused, 0 otherwise.",
      registry=self.registry,
    )
    self.paused_pages: Gauge = Gauge(
      "linkus_paused_pages",
      "Number of individually paused watched pages.",
      registry=self.registry,
    )
    self.next_run_timestamp: Gauge = Gauge(
      "linkus_next_run_timestamp_seconds",
      "Unix timestamp of the next scheduled page-watch Run.",
      registry=self.registry,
    )
    self.last_run_timestamp: Gauge = Gauge(
      "linkus_last_run_timestamp_seconds",
      "Unix timestamp when the most recent page-watch Run finished.",
      registry=self.registry,
    )
    self.last_run_success: Gauge = Gauge(
      "linkus_last_run_success",
      "1 if the most recent page-watch Run succeeded, 0 otherwise.",
      registry=self.registry,
    )
    self.runs_total: Counter = Counter(
      "linkus_runs_total",
      "Total number of completed page-watch Runs.",
      labelnames=("status",),
      registry=self.registry,
    )
    self.run_duration_seconds: Histogram = Histogram(
      "linkus_run_duration_seconds",
      "Duration of completed page-watch Runs in seconds.",
      buckets=RUN_DURATION_BUCKETS,
      registry=self.registry,
    )
    self.page_checks_total: Counter = Counter(
      "linkus_page_checks_total",
      "Total number of completed Page checks by outcome.",
      labelnames=("outcome",),
      registry=self.registry,
    )
    self.page_check_duration_seconds: Histogram = Histogram(
      "linkus_page_check_duration_seconds",
      "Duration of Page checks in seconds.",
      buckets=PAGE_CHECK_DURATION_BUCKETS,
      registry=self.registry,
    )
    self.page_consecutive_failures: Gauge = Gauge(
      "linkus_page_consecutive_failures",
      "Current consecutive failure count for a watched page.",
      labelnames=("slug", "organization"),
      registry=self.registry,
    )
    self.page_incident_active: Gauge = Gauge(
      "linkus_page_incident_active",
      "1 if a Page incident is currently active for the watched page, 0 otherwise.",
      labelnames=("slug", "organization"),
      registry=self.registry,
    )
    self.active_incidents: Gauge = Gauge(
      "linkus_active_incidents",
      "Number of watched pages currently in an active Page incident.",
      registry=self.registry,
    )
    self.llm_calls_total: Counter = Counter(
      "linkus_llm_calls_total",
      "Total number of LLM calls made during page-watch Runs.",
      labelnames=("purpose", "model"),
      registry=self.registry,
    )
    self.llm_tokens_total: Counter = Counter(
      "linkus_llm_tokens_total",
      "Total number of LLM tokens consumed during page-watch Runs.",
      labelnames=("purpose", "model", "direction"),
      registry=self.registry,
    )
    self.llm_call_duration_seconds: Histogram = Histogram(
      "linkus_llm_call_duration_seconds",
      "Duration of LLM calls in seconds.",
      labelnames=("purpose", "model"),
      buckets=LLM_DURATION_BUCKETS,
      registry=self.registry,
    )

    self._run_in_progress: bool = False
    self._active_run_id: str | None = None
    self._active_run_started_at: str | None = None
    self._next_run_at: str | None = None
    self._last_run_id: str | None = None
    self._last_run_status: RunStatus | None = None
    self._last_run_finished_at: str | None = None
    self._last_run_duration_ms: int | None = None
    self._active_incident_count: int = 0
    self._total_runs_recorded: int = 0
    self._total_llm_input_tokens: int = 0
    self._total_llm_output_tokens: int = 0
    self._paused: bool = False
    self._paused_at: str | None = None
    self._startup_delay_until: str | None = None
    self._tracked_page_labels: set[tuple[str, str]] = set()

  def hydrate_from_store(self, store: HistoryStore) -> None:
    """Populates current-state gauges from SQLite on service startup."""
    summaries = store.list_page_summaries()
    self._update_page_gauges(summaries)

    pause_state = store.get_supervisor_paused()
    paused_pages = len(store.list_paused_page_slugs())
    self.set_paused(pause_state.paused, pause_state.paused_at)
    self.set_paused_pages(paused_pages)

    recent_runs = store.list_recent_runs(limit=1)
    if recent_runs:
      latest = recent_runs[0]
      self._last_run_id = latest.id
      self._last_run_status = latest.status
      self._last_run_finished_at = latest.finished_at
      self._last_run_duration_ms = latest.duration_ms

      if latest.finished_at is not None:
        self.last_run_timestamp.set(_iso_to_epoch(latest.finished_at))
        self.last_run_success.set(1.0 if latest.status == "succeeded" else 0.0)

    log.info(
      "hydrated metrics from history store",
      watched_pages=len(summaries),
      active_incidents=self._active_incident_count,
      paused=self._paused,
      paused_pages=paused_pages,
      last_run_id=self._last_run_id,
    )

  def set_paused(self, paused: bool, paused_at: str | None = None) -> None:
    self._paused = paused
    self._paused_at = paused_at if paused else None
    self.paused.set(1.0 if paused else 0.0)

  def set_paused_pages(self, count: int) -> None:
    self.paused_pages.set(float(count))

  def set_startup_delay_until(self, activate_at: dt.datetime | None) -> None:
    self._startup_delay_until = activate_at.isoformat() if activate_at is not None else None

  def set_next_run(self, next_run_at: dt.datetime | None) -> None:
    if next_run_at is None:
      self._next_run_at = None
      self.next_run_timestamp.set(0.0)
      return

    self._next_run_at = next_run_at.isoformat()
    self.next_run_timestamp.set(next_run_at.timestamp())

  def record_run_started(self, run_id: str, started_at: str) -> None:
    self._run_in_progress = True
    self._active_run_id = run_id
    self._active_run_started_at = started_at
    self.run_in_progress.set(1.0)

  def record_run_finished(
    self,
    run: RunRecord,
    page_checks: list[PageCheckRecord],
    llm_calls: list[LlmCallRecord],
    page_summaries: list[PageSummary],
  ) -> RunCompletionLogFields:
    self._run_in_progress = False
    self._active_run_id = None
    self._active_run_started_at = None
    self.run_in_progress.set(0.0)

    self._last_run_id = run.id
    self._last_run_status = run.status
    self._last_run_finished_at = run.finished_at
    self._last_run_duration_ms = run.duration_ms
    self._total_runs_recorded += 1

    duration_seconds = round((run.duration_ms or 0) / MILLISECONDS_PER_SECOND, 3)
    self.runs_total.labels(status=run.status).inc()
    self.run_duration_seconds.observe(duration_seconds)
    self.last_run_timestamp.set(_iso_to_epoch(run.finished_at))
    self.last_run_success.set(1.0 if run.status == "succeeded" else 0.0)

    for check in page_checks:
      self.page_checks_total.labels(outcome=check.outcome).inc()
      self.page_check_duration_seconds.observe(check.duration_ms / MILLISECONDS_PER_SECOND)

    run_input_tokens = 0
    run_output_tokens = 0
    for call in llm_calls:
      self.llm_calls_total.labels(purpose=call.purpose, model=call.model).inc()
      if call.input_tokens > 0:
        self.llm_tokens_total.labels(purpose=call.purpose, model=call.model, direction="input").inc(
          call.input_tokens
        )
      if call.output_tokens > 0:
        self.llm_tokens_total.labels(purpose=call.purpose, model=call.model, direction="output").inc(
          call.output_tokens
        )
      self.llm_call_duration_seconds.labels(purpose=call.purpose, model=call.model).observe(
        call.duration_ms / MILLISECONDS_PER_SECOND
      )
      run_input_tokens += call.input_tokens
      run_output_tokens += call.output_tokens

    self._total_llm_input_tokens += run_input_tokens
    self._total_llm_output_tokens += run_output_tokens
    self._update_page_gauges(page_summaries)

    return RunCompletionLogFields(
      run_id=run.id,
      status=run.status,
      exit_status=run.exit_status,
      duration_seconds=round(duration_seconds, 1),
      page_count=run.page_count,
      succeeded_count=run.succeeded_count,
      failed_count=run.failed_count,
      changed_count=run.changed_count,
      active_incidents=self._active_incident_count,
      llm_calls=len(llm_calls),
      llm_input_tokens=run_input_tokens,
      llm_output_tokens=run_output_tokens,
    )

  def snapshot(self) -> MetricsSnapshot:
    return MetricsSnapshot(
      run_in_progress=self._run_in_progress,
      active_run_id=self._active_run_id,
      active_run_started_at=self._active_run_started_at,
      next_run_at=self._next_run_at,
      last_run_id=self._last_run_id,
      last_run_status=self._last_run_status,
      last_run_finished_at=self._last_run_finished_at,
      last_run_duration_ms=self._last_run_duration_ms,
      active_incident_count=self._active_incident_count,
      total_runs_recorded=self._total_runs_recorded,
      total_llm_input_tokens=self._total_llm_input_tokens,
      total_llm_output_tokens=self._total_llm_output_tokens,
      paused=self._paused,
      paused_at=self._paused_at,
      startup_delay_until=self._startup_delay_until,
    )

  def render_prometheus(self) -> tuple[bytes, str]:
    return generate_latest(self.registry), CONTENT_TYPE_LATEST

  def _update_page_gauges(self, summaries: list[PageSummary]) -> None:
    next_labels: set[tuple[str, str]] = set()
    incident_count = 0
    for summary in summaries:
      organization = summary.organization_name or UNKNOWN_ORGANIZATION
      label_pair = (summary.slug, organization)
      next_labels.add(label_pair)

      self.page_consecutive_failures.labels(slug=summary.slug, organization=organization).set(
        float(summary.consecutive_failures)
      )
      self.page_incident_active.labels(slug=summary.slug, organization=organization).set(
        1.0 if summary.incident_active else 0.0
      )
      if summary.incident_active:
        incident_count += 1

    for stale_slug, stale_org in self._tracked_page_labels - next_labels:
      self.page_consecutive_failures.remove(stale_slug, stale_org)
      self.page_incident_active.remove(stale_slug, stale_org)

    self._tracked_page_labels = next_labels
    self._active_incident_count = incident_count
    self.active_incidents.set(float(incident_count))
