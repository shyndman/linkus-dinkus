"""Embedded aiohttp web server for the Linkus Dinkus dashboard, `/metrics`, and `/healthz`.

Serves server-rendered Jinja2 HTML views (with zero frontend build tooling)
alongside the Prometheus scrape endpoint, container health check, and supervisor
controls:
- `GET /`: supervisor status, active Page incidents, watched pages, recent Runs.
- `POST /runs/trigger`: triggers an immediate Run when wired to the supervisor.
- `POST /supervisor/{pause|resume}`: pauses or resumes scheduled supervisor Runs.
- `GET /runs/{run_id}`: per-Page-check breakdown, LLM usage, and failure log tail.
- `GET /pages/{slug}`: Page check history, health stats, and failure details.
- `POST /pages/{slug}/{pause|resume}`: pauses or resumes a single watched page.
- `GET /metrics`: Prometheus text exposition format from `LinkusMetrics`.
- `GET /healthz`: lightweight JSON liveness response.
"""

import datetime as dt
import os
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Literal, TypedDict
from urllib.parse import quote, urlsplit

import structlog
from aiohttp import web
from jinja2 import Environment, FileSystemLoader, select_autoescape

from history_store import (
  DEFAULT_RECENT_RUNS_LIMIT,
  HistoryStore,
  LlmUsageSummary,
  PageCheckRecord,
  PageSummary,
  RunRecord,
)
from metrics import LinkusMetrics, MetricsSnapshot

log: structlog.stdlib.BoundLogger = structlog.stdlib.get_logger()

TEMPLATES_DIR = Path(__file__).resolve().parent / "templates"
STATIC_DIR = Path(__file__).resolve().parent / "static"
DEFAULT_WEB_HOST = "127.0.0.1"
DEFAULT_WEB_PORT = 8080
MILLISECONDS_PER_SECOND = 1_000
SECONDS_PER_MINUTE = 60
MINUTES_PER_HOUR = 60
RUN_ID_DISPLAY_LENGTH = 8
MIN_RUNS_LIMIT = 10
MAX_RUNS_LIMIT = 200
MAX_SHORT_URL_LENGTH = 64

STATUS_LABELS: dict[str, str] = {
  "succeeded": "Succeeded",
  "failed": "Failed",
  "timed_out": "Timed out",
  "running": "Running",
  "unchanged": "Unchanged",
  "changed": "Changed",
  "initial": "Initial",
  "incident": "Incident",
}

OUTCOME_SORT_PRIORITY: dict[str, int] = {
  "failed": 0,
  "changed": 1,
  "initial": 2,
  "unchanged": 3,
}

type TriggerRunCallback = Callable[[], Awaitable[bool]]
type SetSupervisorPausedCallback = Callable[[bool], Awaitable[None]]
type NoticeKind = Literal["info", "ok"]


@dataclass(frozen=True)
class PageHealthCounts:
  """Aggregate status counts for the Watched Pages table and summary card."""

  total: int
  incidents: int
  failed: int
  changed: int
  ok: int
  paused: int


@dataclass(frozen=True)
class OutcomeCounts:
  """Per-outcome counts for a single Run's Page checks."""

  total: int
  failed: int
  changed: int
  unchanged: int
  initial: int


@dataclass(frozen=True)
class LlmTotals:
  """Grand totals row for the Run detail LLM Usage table."""

  call_count: int
  input_tokens: int
  output_tokens: int
  total_duration_ms: int


@dataclass(frozen=True)
class PageHistoryStats:
  """Summary statistics computed over a Page's recent check history."""

  total_checks: int
  success_count: int
  failed_count: int
  changed_count: int
  success_rate_pct: int | None
  avg_duration_ms: int | None
  last_changed_at: str | None


class OverviewContext(TypedDict):
  """Template context for `overview.html` (`GET /`)."""

  title: str
  active_nav: str
  langfuse_url: str | None
  snapshot: MetricsSnapshot
  incidents: list[PageSummary]
  pages: list[PageSummary]
  page_health: PageHealthCounts
  runs: list[RunRecord]
  runs_limit: int
  has_more_runs: bool
  next_runs_limit: int
  can_trigger_run: bool
  notice: str | None
  notice_kind: NoticeKind


class RunDetailContext(TypedDict):
  """Template context for `run_detail.html` (`GET /runs/{run_id}`)."""

  title: str
  active_nav: str
  langfuse_url: str | None
  run: RunRecord
  page_checks: list[PageCheckRecord]
  outcome_counts: OutcomeCounts
  llm_summary: list[LlmUsageSummary]
  llm_totals: LlmTotals
  prev_run_id: str | None
  next_run_id: str | None
  has_expandable_details: bool


class PageDetailContext(TypedDict):
  """Template context for `page_detail.html` (`GET /pages/{slug}`)."""

  title: str
  active_nav: str
  langfuse_url: str | None
  page: PageSummary
  checks: list[PageCheckRecord]
  page_stats: PageHistoryStats
  has_expandable_details: bool
  notice: str | None
  notice_kind: NoticeKind


class NotFoundContext(TypedDict):
  """Template context for `not_found.html` (404 responses)."""

  title: str
  active_nav: str
  langfuse_url: str | None
  heading: str
  message: str


def format_duration_ms(duration_ms: int | None) -> str:
  if duration_ms is None:
    return "—"
  if duration_ms < MILLISECONDS_PER_SECOND:
    return f"{duration_ms} ms"

  seconds = duration_ms / float(MILLISECONDS_PER_SECOND)
  if seconds < SECONDS_PER_MINUTE:
    return f"{seconds:.1f} s"

  total_minutes, rem_seconds = divmod(int(seconds), SECONDS_PER_MINUTE)
  if total_minutes < MINUTES_PER_HOUR:
    return f"{total_minutes}m {rem_seconds}s"

  hours, rem_minutes = divmod(total_minutes, MINUTES_PER_HOUR)
  return f"{hours}h {rem_minutes}m"


def format_intcomma(value: int | None) -> str:
  if value is None:
    return "—"
  return f"{value:,}"


def format_short_url(url: str) -> str:
  parsed = urlsplit(url)
  host = parsed.netloc.removeprefix("www.")
  path = parsed.path.rstrip("/")
  display = f"{host}{path}" if host else url
  if parsed.query:
    display = f"{display}?…"
  if len(display) > MAX_SHORT_URL_LENGTH:
    return f"{display[: MAX_SHORT_URL_LENGTH - 1]}…"
  return display


def format_utc_timestamp(iso_value: str | None) -> str:
  if not iso_value:
    return "—"
  try:
    parsed = dt.datetime.fromisoformat(iso_value)
  except ValueError:
    return iso_value
  if parsed.tzinfo is not None:
    parsed = parsed.astimezone(dt.UTC)
  return parsed.strftime("%Y-%m-%d %H:%M UTC")


def format_status_label(status: str | None) -> str:
  if not status:
    return "—"
  return STATUS_LABELS.get(status, status.replace("_", " ").capitalize())


def _summarize_page_health(pages: list[PageSummary]) -> PageHealthCounts:
  incidents = sum(1 for p in pages if p.incident_active)
  failed = sum(1 for p in pages if not p.incident_active and p.latest_outcome == "failed")
  changed = sum(1 for p in pages if not p.incident_active and p.latest_outcome == "changed")
  ok = sum(1 for p in pages if not p.incident_active and p.latest_outcome in ("unchanged", "initial"))
  paused = sum(1 for p in pages if p.paused)
  return PageHealthCounts(
    total=len(pages),
    incidents=incidents,
    failed=failed,
    changed=changed,
    ok=ok,
    paused=paused,
  )


def _page_pause_notice(label: str, *, paused: bool) -> tuple[str, NoticeKind]:
  if paused:
    return f"Paused {label}. It will be skipped on future supervisor Runs.", "info"
  return f"Resumed {label}. It will be checked on future Runs.", "ok"


def _summarize_outcomes(checks: list[PageCheckRecord]) -> OutcomeCounts:
  return OutcomeCounts(
    total=len(checks),
    failed=sum(1 for c in checks if c.outcome == "failed"),
    changed=sum(1 for c in checks if c.outcome == "changed"),
    unchanged=sum(1 for c in checks if c.outcome == "unchanged"),
    initial=sum(1 for c in checks if c.outcome == "initial"),
  )


def _summarize_llm_totals(summary: list[LlmUsageSummary]) -> LlmTotals:
  return LlmTotals(
    call_count=sum(row.call_count for row in summary),
    input_tokens=sum(row.input_tokens for row in summary),
    output_tokens=sum(row.output_tokens for row in summary),
    total_duration_ms=sum(row.total_duration_ms for row in summary),
  )


def _compute_page_stats(checks: list[PageCheckRecord]) -> PageHistoryStats:
  total = len(checks)
  if total == 0:
    return PageHistoryStats(
      total_checks=0,
      success_count=0,
      failed_count=0,
      changed_count=0,
      success_rate_pct=None,
      avg_duration_ms=None,
      last_changed_at=None,
    )

  failed = sum(1 for c in checks if c.outcome == "failed")
  success = total - failed
  changed = sum(1 for c in checks if c.outcome == "changed")
  avg_duration = round(sum(c.duration_ms for c in checks) / total)
  last_changed = next((c.finished_at for c in checks if c.outcome == "changed"), None)
  return PageHistoryStats(
    total_checks=total,
    success_count=success,
    failed_count=failed,
    changed_count=changed,
    success_rate_pct=round((success / total) * 100),
    avg_duration_ms=avg_duration,
    last_changed_at=last_changed,
  )


def _parse_runs_limit(raw: str | None) -> int:
  if not raw:
    return DEFAULT_RECENT_RUNS_LIMIT
  try:
    parsed = int(raw)
  except ValueError:
    return DEFAULT_RECENT_RUNS_LIMIT
  return max(MIN_RUNS_LIMIT, min(MAX_RUNS_LIMIT, parsed))


def create_template_environment(templates_dir: Path = TEMPLATES_DIR) -> Environment:
  environment = Environment(
    loader=FileSystemLoader(str(templates_dir)),
    autoescape=select_autoescape(["html", "xml"]),
  )
  environment.filters["duration_ms"] = format_duration_ms
  environment.filters["intcomma"] = format_intcomma
  environment.filters["short_url"] = format_short_url
  environment.filters["utc_time"] = format_utc_timestamp
  environment.filters["status_label"] = format_status_label
  return environment


LANGFUSE_BASE_URL_ENVIRONMENT_VARIABLE = "LANGFUSE_BASE_URL"


def _normalize_optional_url(raw: str | None) -> str | None:
  if not raw:
    return None
  stripped = raw.strip().rstrip("/")
  return stripped or None


class WebServer:
  def __init__(
    self,
    store: HistoryStore,
    metrics: LinkusMetrics,
    set_supervisor_paused: SetSupervisorPausedCallback,
    host: str = DEFAULT_WEB_HOST,
    port: int = DEFAULT_WEB_PORT,
    templates_dir: Path = TEMPLATES_DIR,
    static_dir: Path = STATIC_DIR,
    trigger_run: TriggerRunCallback | None = None,
    langfuse_base_url: str | None = None,
  ) -> None:
    self.store: HistoryStore = store
    self.metrics: LinkusMetrics = metrics
    self.host: str = host
    self.port: int = port
    self._static_dir: Path = static_dir
    self._trigger_run: TriggerRunCallback | None = trigger_run
    self._set_supervisor_paused: SetSupervisorPausedCallback = set_supervisor_paused
    self._langfuse_url: str | None = _normalize_optional_url(
      langfuse_base_url
      if langfuse_base_url is not None
      else os.environ.get(LANGFUSE_BASE_URL_ENVIRONMENT_VARIABLE)
    )
    self._templates: Environment = create_template_environment(templates_dir)
    self._runner: web.AppRunner | None = None

  def build_app(self) -> web.Application:
    app = web.Application()
    _ = app.router.add_get("/", self.handle_overview)
    _ = app.router.add_post("/runs/trigger", self.handle_trigger_run)
    _ = app.router.add_post("/supervisor/{action:pause|resume}", self.handle_supervisor_pause)
    _ = app.router.add_get("/runs/{run_id}", self.handle_run_detail)
    _ = app.router.add_get("/pages/{slug}", self.handle_page_detail)
    _ = app.router.add_post("/pages/{slug}/{action:pause|resume}", self.handle_page_pause)
    _ = app.router.add_get("/metrics", self.handle_metrics)
    _ = app.router.add_get("/healthz", self.handle_healthz)
    _ = app.router.add_static("/static", self._static_dir)
    return app

  async def start(self) -> None:
    app = self.build_app()
    runner = web.AppRunner(app, access_log=None)
    await runner.setup()

    site = web.TCPSite(runner, host=self.host, port=self.port)
    await site.start()
    self._runner = runner
    log.info("web server listening", host=self.host, port=self.port)

  async def stop(self) -> None:
    if self._runner is None:
      return

    await self._runner.cleanup()
    self._runner = None
    log.info("web server stopped")

  def _render_not_found(self, heading: str, message: str) -> web.Response:
    context: NotFoundContext = {
      "title": f"{heading} — Linkus Dinkus",
      "active_nav": "",
      "langfuse_url": self._langfuse_url,
      "heading": heading,
      "message": message,
    }
    html = self._templates.get_template("not_found.html").render(**context)
    return web.Response(text=html, status=404, content_type="text/html")

  async def handle_overview(self, request: web.Request) -> web.Response:
    runs_limit = _parse_runs_limit(request.query.get("runs"))
    pages = self.store.list_page_summaries()
    incidents = [page for page in pages if page.incident_active]
    runs_plus_one = self.store.list_recent_runs(limit=runs_limit + 1)
    has_more_runs = len(runs_plus_one) > runs_limit
    runs = runs_plus_one[:runs_limit]

    pages_by_slug = {page.slug: page for page in pages}
    notice: str | None = None
    notice_kind: NoticeKind = "info"
    if request.query.get("triggered") == "1":
      notice = "Manual Run started. Page checks will appear as it completes."
      notice_kind = "ok"
    elif request.query.get("already_running") == "1":
      notice = "A Run is already in progress."
      notice_kind = "info"
    elif request.query.get("paused") == "1":
      notice = "Scheduled Runs paused. Any Run in progress will finish."
      notice_kind = "info"
    elif request.query.get("resumed") == "1":
      notice = "Scheduled Runs resumed."
      notice_kind = "ok"
    elif (paused_slug := request.query.get("page_paused")) is not None:
      page = pages_by_slug.get(paused_slug)
      label = (page.organization_name or page.slug) if page is not None else paused_slug
      notice, notice_kind = _page_pause_notice(label, paused=True)
    elif (resumed_slug := request.query.get("page_resumed")) is not None:
      page = pages_by_slug.get(resumed_slug)
      label = (page.organization_name or page.slug) if page is not None else resumed_slug
      notice, notice_kind = _page_pause_notice(label, paused=False)

    context: OverviewContext = {
      "title": "Linkus Dinkus",
      "active_nav": "overview",
      "langfuse_url": self._langfuse_url,
      "snapshot": self.metrics.snapshot(),
      "incidents": incidents,
      "pages": pages,
      "page_health": _summarize_page_health(pages),
      "runs": runs,
      "runs_limit": runs_limit,
      "has_more_runs": has_more_runs,
      "next_runs_limit": min(MAX_RUNS_LIMIT, runs_limit + DEFAULT_RECENT_RUNS_LIMIT),
      "can_trigger_run": self._trigger_run is not None,
      "notice": notice,
      "notice_kind": notice_kind,
    }
    html = self._templates.get_template("overview.html").render(**context)
    return web.Response(text=html, content_type="text/html")

  async def handle_trigger_run(self, _request: web.Request) -> web.Response:
    if self._trigger_run is None:
      raise web.HTTPServiceUnavailable(text="Manual run trigger is not configured.")

    started = await self._trigger_run()
    location = "/?triggered=1" if started else "/?already_running=1"
    raise web.HTTPSeeOther(location=location)

  async def handle_supervisor_pause(self, request: web.Request) -> web.Response:
    paused = request.match_info["action"] == "pause"
    await self._set_supervisor_paused(paused)
    location = "/?paused=1" if paused else "/?resumed=1"
    raise web.HTTPSeeOther(location=location)

  async def handle_page_pause(self, request: web.Request) -> web.Response:
    slug = request.match_info["slug"]
    page, _ = self.store.get_page_history(slug, limit=0)
    if page is None:
      return self._render_not_found("Page not found", f"No watched Page with slug {slug!r} was found.")

    paused = request.match_info["action"] == "pause"
    if paused:
      self.store.pause_page(slug, page.url, page.organization_name)
    else:
      self.store.resume_page(slug)
    self.metrics.set_paused_pages(len(self.store.list_paused_page_slugs()))

    post_data = await request.post()
    if post_data.get("return_to") == "/":
      query_key = "page_paused" if paused else "page_resumed"
      location = f"/?{query_key}={quote(slug, safe='')}"
    else:
      query_key = "paused" if paused else "resumed"
      location = f"/pages/{quote(slug, safe='')}?{query_key}=1"
    raise web.HTTPSeeOther(location=location)

  async def handle_run_detail(self, request: web.Request) -> web.Response:
    run_id = request.match_info["run_id"]
    run, page_checks, llm_calls = self.store.get_run(run_id)
    if run is None:
      return self._render_not_found("Run not found", f"No Run with ID {run_id!r} exists in history.")

    sorted_checks = sorted(
      page_checks,
      key=lambda c: (
        OUTCOME_SORT_PRIORITY.get(c.outcome, 99),
        (c.organization_name or c.slug).lower(),
      ),
    )
    llm_summary = self.store.summarize_llm_calls(llm_calls)
    prev_run_id, next_run_id = self.store.get_adjacent_run_ids(run_id)
    has_expandable = any(c.error_stack or c.log_excerpt for c in sorted_checks)

    context: RunDetailContext = {
      "title": f"Run {run.id[:RUN_ID_DISPLAY_LENGTH]} — Linkus Dinkus",
      "active_nav": "",
      "langfuse_url": self._langfuse_url,
      "run": run,
      "page_checks": sorted_checks,
      "outcome_counts": _summarize_outcomes(sorted_checks),
      "llm_summary": llm_summary,
      "llm_totals": _summarize_llm_totals(llm_summary),
      "prev_run_id": prev_run_id,
      "next_run_id": next_run_id,
      "has_expandable_details": has_expandable,
    }
    html = self._templates.get_template("run_detail.html").render(**context)
    return web.Response(text=html, content_type="text/html")

  async def handle_page_detail(self, request: web.Request) -> web.Response:
    slug = request.match_info["slug"]
    page, checks = self.store.get_page_history(slug)
    if page is None:
      return self._render_not_found("Page not found", f"No watched Page with slug {slug!r} was found.")

    label = page.organization_name or page.slug
    notice: str | None = None
    notice_kind: NoticeKind = "info"
    if request.query.get("paused") == "1":
      notice, notice_kind = _page_pause_notice(label, paused=True)
    elif request.query.get("resumed") == "1":
      notice, notice_kind = _page_pause_notice(label, paused=False)

    has_expandable = any(c.error_stack or c.log_excerpt for c in checks)
    context: PageDetailContext = {
      "title": f"{label} — Linkus Dinkus",
      "active_nav": "",
      "langfuse_url": self._langfuse_url,
      "page": page,
      "checks": checks,
      "page_stats": _compute_page_stats(checks),
      "has_expandable_details": has_expandable,
      "notice": notice,
      "notice_kind": notice_kind,
    }
    html = self._templates.get_template("page_detail.html").render(**context)
    return web.Response(text=html, content_type="text/html")

  async def handle_metrics(self, _request: web.Request) -> web.Response:
    payload, content_type = self.metrics.render_prometheus()
    return web.Response(body=payload, headers={"Content-Type": content_type})

  async def handle_healthz(self, _request: web.Request) -> web.Response:
    return web.json_response({"status": "ok"})
