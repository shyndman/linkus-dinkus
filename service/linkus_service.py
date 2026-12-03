"""Linkus Dinkus container supervisor.

Owns the container's single asyncio event loop and coordinates:
1. Scheduled page-watch Runs (`bin/run-page-watch`), recording Run lifecycle
   and metrics via a `track_run` context manager backed by SQLite.
2. Supervision of the long-running Telegram bookmark bot (`bin/run-bookmark-bot`).
3. The embedded read-only aiohttp web dashboard and Prometheus `/metrics` server.
"""

import asyncio
import datetime as dt
import json
import logging
import os
import re
import signal
import sys
import time
import uuid
from collections.abc import Callable, Generator
from contextlib import contextmanager
from dataclasses import dataclass
from io import BufferedWriter
from pathlib import Path
from typing import Literal, TypedDict, cast
from zoneinfo import ZoneInfo

import structlog
from scheduler.asyncio import Scheduler
from scheduler.trigger import Friday, Monday, Saturday, Sunday, Thursday, Tuesday, Wednesday
from scheduler.trigger.core import Weekday

from history_store import RUN_HISTORY_FILENAME, HistoryStore, RunStatus
from metrics import LinkusMetrics
from web_server import DEFAULT_WEB_HOST, DEFAULT_WEB_PORT, WebServer

PROJECT_ROOT = Path(__file__).resolve().parent.parent
SCHEDULE_PATH = PROJECT_ROOT / "snapshots" / "schedule.json"
PAGE_WATCH_LOG_PATH = PROJECT_ROOT / "snapshots" / "page-watch.log"
RUN_HISTORY_PATH = PROJECT_ROOT / "snapshots" / RUN_HISTORY_FILENAME
PAGE_WATCH_COMMAND = PROJECT_ROOT / "bin" / "run-page-watch"
FAILURE_NOTIFICATION_COMMAND = PROJECT_ROOT / "bin" / "notify-page-watch-failure"
BOOKMARK_BOT_COMMAND = PROJECT_ROOT / "bin" / "run-bookmark-bot"

PAGE_WATCH_TIMEOUT = dt.timedelta(hours=1)
MISSING_SCHEDULE_RETRY_DELAY = dt.timedelta(seconds=30)
BOOKMARK_BOT_RESTART_DELAY = dt.timedelta(seconds=10)
CHILD_STOP_TIMEOUT = dt.timedelta(seconds=90)
OUTPUT_CHUNK_BYTES = 64 * 1024
PROCESS_LOG_TAIL_LIMIT_BYTES = 32 * 1024
PAGE_WATCH_JOB_TAG = "page-watch"
WEB_HOST_ENVIRONMENT_VARIABLE = "WEB_HOST"
WEB_PORT_ENVIRONMENT_VARIABLE = "WEB_PORT"
ANSI_ESCAPE_PATTERN = re.compile(r"\x1b\[[0-9;]*[A-Za-z]")

WEEKDAY_TRIGGERS: dict[str, Callable[[dt.time], Weekday]] = {
    "monday": Monday,
    "tuesday": Tuesday,
    "wednesday": Wednesday,
    "thursday": Thursday,
    "friday": Friday,
    "saturday": Saturday,
    "sunday": Sunday,
}


# Mirrors PageWatchScheduleSchema in src/page-watch/run.ts, which validates the file before writing it.
class CyclicJob(TypedDict):
    kind: Literal["cyclic"]
    intervalMinutes: int


class DailyJob(TypedDict):
    kind: Literal["daily"]
    times: list[str]


class WeeklyJob(TypedDict):
    kind: Literal["weekly"]
    days: list[str]
    times: list[str]


type ScheduleJob = CyclicJob | DailyJob | WeeklyJob


class PageWatchSchedule(TypedDict):
    jobs: list[ScheduleJob]


log: structlog.stdlib.BoundLogger = structlog.stdlib.get_logger()


async def copy_output(reader: asyncio.StreamReader, log_file: BufferedWriter) -> None:
    """Shows child output in the container log and keeps the file current for in-run incident alerts."""
    while chunk := await reader.read(OUTPUT_CHUNK_BYTES):
        _ = sys.stdout.buffer.write(chunk)
        _ = sys.stdout.buffer.flush()

        _ = log_file.write(chunk)
        log_file.flush()


def read_process_log_tail(log_path: Path) -> str | None:
    if not log_path.exists():
        return None

    raw = log_path.read_bytes()[-PROCESS_LOG_TAIL_LIMIT_BYTES:]
    return ANSI_ESCAPE_PATTERN.sub("", raw.decode("utf-8", errors="replace"))


@dataclass
class ActiveRun:
    """Mutable handle yielded by `track_run` so the caller can report subprocess outcome."""

    run_id: str
    exit_status: int = 1
    timed_out: bool = False

    def complete(self, exit_status: int, *, timed_out: bool = False) -> None:
        self.exit_status = exit_status
        self.timed_out = timed_out


@contextmanager
def track_run(
    history_store: HistoryStore,
    metrics: LinkusMetrics,
    log_path: Path,
) -> Generator[ActiveRun]:
    """Records Run start, completion, retention pruning, metrics, and summary logging."""
    run = ActiveRun(run_id=str(uuid.uuid4()))
    started_at_iso = dt.datetime.now(dt.UTC).isoformat()
    started_at = time.monotonic()

    history_store.start_run(run.run_id, started_at_iso)
    metrics.record_run_started(run.run_id, started_at_iso)
    log.info("starting a page watch", run_id=run.run_id, log_path=str(log_path))

    try:
        yield run
    finally:
        duration_ms = round((time.monotonic() - started_at) * 1_000)
        finished_at_iso = dt.datetime.now(dt.UTC).isoformat()
        status: RunStatus = "timed_out" if run.timed_out else ("succeeded" if run.exit_status == 0 else "failed")
        log_tail = read_process_log_tail(log_path) if status != "succeeded" else None

        history_store.finish_run(run.run_id, finished_at_iso, duration_ms, status, run.exit_status, log_tail)
        _ = history_store.prune_old_runs()

        run_record, page_checks, llm_calls = history_store.get_run(run.run_id)
        if run_record is not None:
            log_fields = metrics.record_run_finished(
                run_record,
                page_checks,
                llm_calls,
                history_store.list_page_summaries(),
            )
            log.info("the page watch finished", **log_fields.as_dict())
        else:
            log.info(
                "the page watch finished",
                run_id=run.run_id,
                exit_status=run.exit_status,
                duration_seconds=round(duration_ms / 1_000, 1),
            )


class Service:
    """Supervises scheduled page-watch Runs and the Telegram bookmark bot."""

    def __init__(
        self,
        timezone: ZoneInfo,
        scheduler: Scheduler,
        history_store: HistoryStore,
        metrics: LinkusMetrics,
    ) -> None:
        self.timezone: ZoneInfo = timezone
        self.scheduler: Scheduler = scheduler
        self.history_store: HistoryStore = history_store
        self.metrics: LinkusMetrics = metrics
        self.page_watch_lock: asyncio.Lock = asyncio.Lock()
        self.children: set[asyncio.subprocess.Process] = set()
        self.installed_schedule_text: str | None = None

    async def run_page_watch(self) -> None:
        if self.page_watch_lock.locked():
            log.warning("skipping a page watch because the previous one is still running")
            return

        async with self.page_watch_lock:
            exit_status = await self.run_logged_page_watch()
            if exit_status != 0:
                await self.notify_failure(exit_status)

            self.apply_schedule()
            self.update_next_run_metric()

    async def run_logged_page_watch(self) -> int:
        with track_run(self.history_store, self.metrics, PAGE_WATCH_LOG_PATH) as active_run:
            timed_out = False
            with PAGE_WATCH_LOG_PATH.open("wb") as log_file:
                # The service owns this pipe. A process left behind by the run may hold its write end,
                # and an asyncio-owned pipe would then delay Process.wait() until that process exits.
                read_descriptor, write_descriptor = os.pipe()
                process = await asyncio.create_subprocess_exec(
                    PAGE_WATCH_COMMAND,
                    cwd=PROJECT_ROOT,
                    env={
                        **os.environ,
                        "PAGE_WATCH_LOG_FILE": str(PAGE_WATCH_LOG_PATH),
                        "PAGE_WATCH_RUN_ID": active_run.run_id,
                    },
                    stdin=asyncio.subprocess.DEVNULL,
                    stdout=write_descriptor,
                    stderr=write_descriptor,
                    start_new_session=True,
                )
                os.close(write_descriptor)
                self.children.add(process)

                reader = asyncio.StreamReader()
                transport, _ = await asyncio.get_running_loop().connect_read_pipe(
                    lambda: asyncio.StreamReaderProtocol(reader),
                    os.fdopen(read_descriptor, "rb", buffering=0),
                )
                output = asyncio.create_task(copy_output(reader, log_file))

                try:
                    _ = await asyncio.wait_for(process.wait(), PAGE_WATCH_TIMEOUT.total_seconds())
                except TimeoutError:
                    timed_out = True
                    log.error(
                        "the page watch timed out; killing it",
                        run_id=active_run.run_id,
                        timeout_seconds=PAGE_WATCH_TIMEOUT.total_seconds(),
                    )
                    os.killpg(process.pid, signal.SIGKILL)
                    _ = await process.wait()
                self.children.discard(process)

                self.kill_leftover_processes(process)
                await output
                transport.close()

            exit_status = process.returncode
            assert exit_status is not None
            active_run.complete(exit_status, timed_out=timed_out)
            return exit_status

    def update_next_run_metric(self) -> None:
        jobs = [job for job in self.scheduler.jobs if PAGE_WATCH_JOB_TAG in job.tags]
        next_times = [job.datetime for job in jobs]
        self.metrics.set_next_run(min(next_times) if next_times else None)

    def kill_leftover_processes(self, process: asyncio.subprocess.Process) -> None:
        """Ends the finished run's remaining processes, as a oneshot unit's cgroup cleanup did."""
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            log.debug("the page watch left no processes behind")
            return

        log.warning("killed processes left behind by the page watch", process_group=process.pid)

    async def notify_failure(self, exit_status: int) -> None:
        log.error("the page watch failed; sending its failure notification", exit_status=exit_status)

        process = await asyncio.create_subprocess_exec(
            FAILURE_NOTIFICATION_COMMAND,
            cwd=PROJECT_ROOT,
            env={
                **os.environ,
                "PAGE_WATCH_LOG_FILE": str(PAGE_WATCH_LOG_PATH),
                "PAGE_WATCH_EXIT_STATUS": str(exit_status),
            },
            stdin=asyncio.subprocess.DEVNULL,
            start_new_session=True,
        )
        self.children.add(process)
        notification_status = await process.wait()
        self.children.discard(process)

        if notification_status != 0:
            log.error("the failure notification could not be sent", exit_status=notification_status)
            return
        log.info("sent the failure notification")

    def apply_schedule(self) -> None:
        if not SCHEDULE_PATH.exists():
            log.warning(
                "no schedule has been saved yet; retrying the page watch",
                schedule_path=str(SCHEDULE_PATH),
                retry_seconds=MISSING_SCHEDULE_RETRY_DELAY.total_seconds(),
            )
            _ = self.scheduler.once(MISSING_SCHEDULE_RETRY_DELAY, self.run_page_watch, alias="page watch retry")
            return

        schedule_text = SCHEDULE_PATH.read_text(encoding="utf-8")
        if schedule_text == self.installed_schedule_text:
            log.debug("the schedule did not change")
            return

        schedule = cast(PageWatchSchedule, json.loads(schedule_text))
        removed_job_count = self.scheduler.delete_jobs(tags={PAGE_WATCH_JOB_TAG})
        for job in schedule["jobs"]:
            self.add_job(job)

        self.installed_schedule_text = schedule_text
        log.info(
            "installed the page-watch schedule",
            removed_job_count=removed_job_count,
            schedule=schedule_text.strip(),
        )
        log.info("scheduled jobs", jobs=str(self.scheduler))

    def add_job(self, job: ScheduleJob) -> None:
        tags = {PAGE_WATCH_JOB_TAG}

        match job["kind"]:
            case "cyclic":
                self.scheduler.cyclic(
                    dt.timedelta(minutes=job["intervalMinutes"]),
                    self.run_page_watch,
                    tags=tags,
                    alias="page watch",
                )
            case "daily":
                self.scheduler.daily(
                    [self.clock_time(text) for text in job["times"]],
                    self.run_page_watch,
                    tags=tags,
                    alias="page watch",
                )
            case "weekly":
                self.scheduler.weekly(
                    [WEEKDAY_TRIGGERS[day](self.clock_time(text)) for day in job["days"] for text in job["times"]],
                    self.run_page_watch,
                    tags=tags,
                    alias="page watch",
                )

    def clock_time(self, text: str) -> dt.time:
        return dt.time.fromisoformat(text).replace(tzinfo=self.timezone)

    async def supervise_bookmark_bot(self) -> None:
        while True:
            log.info("starting the bookmark bot")
            process = await asyncio.create_subprocess_exec(
                BOOKMARK_BOT_COMMAND,
                cwd=PROJECT_ROOT,
                stdin=asyncio.subprocess.DEVNULL,
                start_new_session=True,
            )
            self.children.add(process)
            exit_status = await process.wait()
            self.children.discard(process)

            if exit_status == 0:
                log.warning("the bookmark bot exited cleanly; it will not be restarted")
                return

            log.error(
                "the bookmark bot failed; restarting it",
                exit_status=exit_status,
                restart_seconds=BOOKMARK_BOT_RESTART_DELAY.total_seconds(),
            )
            await asyncio.sleep(BOOKMARK_BOT_RESTART_DELAY.total_seconds())

    async def stop_children(self) -> None:
        running = [process for process in self.children if process.returncode is None]
        log.info("stopping child processes", child_count=len(running))

        for process in running:
            os.killpg(process.pid, signal.SIGTERM)

        _, still_running = await asyncio.wait(
            [asyncio.create_task(process.wait()) for process in running],
            timeout=CHILD_STOP_TIMEOUT.total_seconds(),
        )
        if not still_running:
            log.info("every child process stopped")
            return

        log.error(
            "child processes ignored SIGTERM; killing them",
            child_count=len(still_running),
            timeout_seconds=CHILD_STOP_TIMEOUT.total_seconds(),
        )
        for process in running:
            if process.returncode is None:
                os.killpg(process.pid, signal.SIGKILL)


async def run(timezone: ZoneInfo) -> None:
    stopping = asyncio.Event()
    loop = asyncio.get_running_loop()
    for stop_signal in (signal.SIGTERM, signal.SIGINT):
        loop.add_signal_handler(stop_signal, stopping.set)

    history_store = HistoryStore(RUN_HISTORY_PATH)
    _ = history_store.mark_interrupted_runs_failed()
    _ = history_store.prune_old_runs()

    metrics = LinkusMetrics()
    metrics.hydrate_from_store(history_store)

    web_host = os.environ.get(WEB_HOST_ENVIRONMENT_VARIABLE, DEFAULT_WEB_HOST)
    web_port = int(os.environ.get(WEB_PORT_ENVIRONMENT_VARIABLE, str(DEFAULT_WEB_PORT)))
    web_server = WebServer(history_store, metrics, host=web_host, port=web_port)
    await web_server.start()

    service = Service(
        timezone,
        Scheduler(tzinfo=timezone, logger=logging.getLogger("scheduler")),
        history_store,
        metrics,
    )
    log.info("Linkus Dinkus is starting", timezone=str(timezone), project_root=str(PROJECT_ROOT))

    if SCHEDULE_PATH.exists():
        service.apply_schedule()
        service.update_next_run_metric()

    bookmark_bot = asyncio.create_task(service.supervise_bookmark_bot())
    _ = service.scheduler.once(dt.timedelta(), service.run_page_watch, alias="startup page watch")

    _ = await stopping.wait()
    log.info("Linkus Dinkus is stopping")

    # Cancel scheduled runs first so terminated children are not reported as page-watch failures.
    _ = service.scheduler.delete_jobs()
    _ = bookmark_bot.cancel()
    await service.stop_children()
    await web_server.stop()
    log.info("Linkus Dinkus stopped")


LOG_FORMAT_ENVIRONMENT_VARIABLE = "LOG_FORMAT"
JSON_LOG_FORMAT = "json"


def configure_logging() -> None:
    if os.environ.get(LOG_FORMAT_ENVIRONMENT_VARIABLE) == JSON_LOG_FORMAT:
        shared_processors: list[structlog.types.Processor] = [
            structlog.processors.add_log_level,
            structlog.processors.TimeStamper(fmt="iso", utc=True),
            structlog.processors.EventRenamer("message"),
        ]

        formatter = structlog.stdlib.ProcessorFormatter(
            foreign_pre_chain=[
                structlog.stdlib.add_logger_name,
                *shared_processors,
            ],
            processors=[
                structlog.stdlib.ProcessorFormatter.remove_processors_meta,
                structlog.processors.JSONRenderer(),
            ],
        )

        handler = logging.StreamHandler()
        handler.setFormatter(formatter)

        root_logger = logging.getLogger()
        root_logger.handlers.clear()
        root_logger.addHandler(handler)
        root_logger.setLevel(logging.INFO)

        structlog.configure(
            processors=[
                *shared_processors,
                structlog.processors.JSONRenderer(),
            ],
        )
        return

    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(name)s: %(message)s")
    structlog.configure(
        processors=[
            structlog.processors.add_log_level,
            structlog.processors.TimeStamper(fmt="iso"),
            structlog.dev.ConsoleRenderer(colors=False),
        ],
    )


def main() -> None:
    configure_logging()

    asyncio.run(run(ZoneInfo(os.environ["TZ"])))


if __name__ == "__main__":
    main()
