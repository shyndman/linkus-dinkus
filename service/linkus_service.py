"""Linkus Dinkus container process: runs scheduled page watches and keeps the bookmark bot running."""

import asyncio
import datetime as dt
import json
import logging
import os
import signal
import sys
import time
from collections.abc import Callable
from io import BufferedWriter
from pathlib import Path
from typing import Literal, TypedDict, cast
from zoneinfo import ZoneInfo

import structlog
from scheduler.asyncio import Scheduler
from scheduler.trigger import Friday, Monday, Saturday, Sunday, Thursday, Tuesday, Wednesday
from scheduler.trigger.core import Weekday

PROJECT_ROOT = Path(__file__).resolve().parent.parent
SCHEDULE_PATH = PROJECT_ROOT / "snapshots" / "schedule.json"
PAGE_WATCH_LOG_PATH = PROJECT_ROOT / "snapshots" / "page-watch.log"
PAGE_WATCH_COMMAND = PROJECT_ROOT / "bin" / "run-page-watch"
FAILURE_NOTIFICATION_COMMAND = PROJECT_ROOT / "bin" / "notify-page-watch-failure"
BOOKMARK_BOT_COMMAND = PROJECT_ROOT / "bin" / "run-bookmark-bot"

PAGE_WATCH_TIMEOUT = dt.timedelta(hours=1)
MISSING_SCHEDULE_RETRY_DELAY = dt.timedelta(seconds=30)
BOOKMARK_BOT_RESTART_DELAY = dt.timedelta(seconds=10)
CHILD_STOP_TIMEOUT = dt.timedelta(seconds=90)
OUTPUT_CHUNK_BYTES = 64 * 1024
PAGE_WATCH_JOB_TAG = "page-watch"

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


class Service:
    def __init__(self, timezone: ZoneInfo, scheduler: Scheduler) -> None:
        self.timezone: ZoneInfo = timezone
        self.scheduler: Scheduler = scheduler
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

    async def run_logged_page_watch(self) -> int:
        log.info("starting a page watch", log_path=str(PAGE_WATCH_LOG_PATH))
        started_at = time.monotonic()

        with PAGE_WATCH_LOG_PATH.open("wb") as log_file:
            # The service owns this pipe. A process left behind by the run may hold its write end,
            # and an asyncio-owned pipe would then delay Process.wait() until that process exits.
            read_descriptor, write_descriptor = os.pipe()
            process = await asyncio.create_subprocess_exec(
                PAGE_WATCH_COMMAND,
                cwd=PROJECT_ROOT,
                env={**os.environ, "PAGE_WATCH_LOG_FILE": str(PAGE_WATCH_LOG_PATH)},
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
                log.error("the page watch timed out; killing it", timeout_seconds=PAGE_WATCH_TIMEOUT.total_seconds())
                os.killpg(process.pid, signal.SIGKILL)
                _ = await process.wait()
            self.children.discard(process)

            self.kill_leftover_processes(process)
            await output
            transport.close()

        exit_status = process.returncode
        assert exit_status is not None
        log.info(
            "the page watch finished",
            exit_status=exit_status,
            duration_seconds=round(time.monotonic() - started_at, 1),
        )
        return exit_status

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

    service = Service(timezone, Scheduler(tzinfo=timezone, logger=logging.getLogger("scheduler")))
    log.info("Linkus Dinkus is starting", timezone=str(timezone), project_root=str(PROJECT_ROOT))

    if SCHEDULE_PATH.exists():
        service.apply_schedule()

    bookmark_bot = asyncio.create_task(service.supervise_bookmark_bot())
    _ = service.scheduler.once(dt.timedelta(), service.run_page_watch, alias="startup page watch")

    _ = await stopping.wait()
    log.info("Linkus Dinkus is stopping")

    # Cancel scheduled runs first so terminated children are not reported as page-watch failures.
    _ = service.scheduler.delete_jobs()
    _ = bookmark_bot.cancel()
    await service.stop_children()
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
