"""Embedded aiohttp web server for the Linkus Dinkus dashboard, `/metrics`, and `/healthz`.

Serves read-only, server-rendered Jinja2 HTML views (with zero frontend build
tooling) alongside the Prometheus scrape endpoint and container health check:
- `GET /`: supervisor status, active Page incidents, watched pages, recent Runs.
- `GET /runs/{run_id}`: per-Page-check breakdown, LLM usage, and failure log tail.
- `GET /pages/{slug}`: Page check history and failure details (stack traces behind `<details>`).
- `GET /metrics`: Prometheus text exposition format from `LinkusMetrics`.
- `GET /healthz`: lightweight JSON liveness response.
"""

from pathlib import Path
from typing import TypedDict

import structlog
from aiohttp import web
from jinja2 import Environment, FileSystemLoader, select_autoescape

from history_store import HistoryStore, LlmUsageSummary, PageCheckRecord, PageSummary, RunRecord
from metrics import LinkusMetrics, MetricsSnapshot

log: structlog.stdlib.BoundLogger = structlog.stdlib.get_logger()

TEMPLATES_DIR = Path(__file__).resolve().parent / "templates"
DEFAULT_WEB_HOST = "127.0.0.1"
DEFAULT_WEB_PORT = 8080
MILLISECONDS_PER_SECOND = 1_000
SECONDS_PER_MINUTE = 60
RUN_ID_DISPLAY_LENGTH = 8


class OverviewContext(TypedDict):
    """Template context for `overview.html` (`GET /`)."""

    title: str
    snapshot: MetricsSnapshot
    incidents: list[PageSummary]
    pages: list[PageSummary]
    runs: list[RunRecord]


class RunDetailContext(TypedDict):
    """Template context for `run_detail.html` (`GET /runs/{run_id}`)."""

    title: str
    run: RunRecord
    page_checks: list[PageCheckRecord]
    llm_summary: list[LlmUsageSummary]


class PageDetailContext(TypedDict):
    """Template context for `page_detail.html` (`GET /pages/{slug}`)."""

    title: str
    page: PageSummary
    checks: list[PageCheckRecord]


def format_duration_ms(duration_ms: int | None) -> str:
    if duration_ms is None:
        return "—"
    if duration_ms < MILLISECONDS_PER_SECOND:
        return f"{duration_ms} ms"

    seconds = duration_ms / float(MILLISECONDS_PER_SECOND)
    if seconds < SECONDS_PER_MINUTE:
        return f"{seconds:.1f} s"

    minutes, rem_seconds = divmod(int(seconds), SECONDS_PER_MINUTE)
    return f"{minutes}m {rem_seconds}s"


def create_template_environment(templates_dir: Path = TEMPLATES_DIR) -> Environment:
    environment = Environment(
        loader=FileSystemLoader(str(templates_dir)),
        autoescape=select_autoescape(["html", "xml"]),
    )
    environment.filters["duration_ms"] = format_duration_ms
    return environment


class WebServer:
    def __init__(
        self,
        store: HistoryStore,
        metrics: LinkusMetrics,
        host: str = DEFAULT_WEB_HOST,
        port: int = DEFAULT_WEB_PORT,
        templates_dir: Path = TEMPLATES_DIR,
    ) -> None:
        self.store: HistoryStore = store
        self.metrics: LinkusMetrics = metrics
        self.host: str = host
        self.port: int = port
        self._templates: Environment = create_template_environment(templates_dir)
        self._runner: web.AppRunner | None = None

    def build_app(self) -> web.Application:
        app = web.Application()
        _ = app.router.add_get("/", self.handle_overview)
        _ = app.router.add_get("/runs/{run_id}", self.handle_run_detail)
        _ = app.router.add_get("/pages/{slug}", self.handle_page_detail)
        _ = app.router.add_get("/metrics", self.handle_metrics)
        _ = app.router.add_get("/healthz", self.handle_healthz)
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

    async def handle_overview(self, _request: web.Request) -> web.Response:
        pages = self.store.list_page_summaries()
        incidents = [page for page in pages if page.incident_active]
        runs = self.store.list_recent_runs()
        context: OverviewContext = {
            "title": "Linkus Dinkus",
            "snapshot": self.metrics.snapshot(),
            "incidents": incidents,
            "pages": pages,
            "runs": runs,
        }
        html = self._templates.get_template("overview.html").render(**context)
        return web.Response(text=html, content_type="text/html")

    async def handle_run_detail(self, request: web.Request) -> web.Response:
        run_id = request.match_info["run_id"]
        run, page_checks, llm_calls = self.store.get_run(run_id)
        if run is None:
            raise web.HTTPNotFound(text=f"Run not found: {run_id}")

        context: RunDetailContext = {
            "title": f"Run {run.id[:RUN_ID_DISPLAY_LENGTH]} — Linkus Dinkus",
            "run": run,
            "page_checks": page_checks,
            "llm_summary": self.store.summarize_llm_calls(llm_calls),
        }
        html = self._templates.get_template("run_detail.html").render(**context)
        return web.Response(text=html, content_type="text/html")

    async def handle_page_detail(self, request: web.Request) -> web.Response:
        slug = request.match_info["slug"]
        page, checks = self.store.get_page_history(slug)
        if page is None:
            raise web.HTTPNotFound(text=f"Page not found: {slug}")

        label = page.organization_name or page.slug
        context: PageDetailContext = {
            "title": f"{label} — Linkus Dinkus",
            "page": page,
            "checks": checks,
        }
        html = self._templates.get_template("page_detail.html").render(**context)
        return web.Response(text=html, content_type="text/html")

    async def handle_metrics(self, _request: web.Request) -> web.Response:
        payload, content_type = self.metrics.render_prometheus()
        return web.Response(body=payload, headers={"Content-Type": content_type})

    async def handle_healthz(self, _request: web.Request) -> web.Response:
        return web.json_response({"status": "ok"})
