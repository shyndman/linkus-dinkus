"""Linkus Dinkus container supervisor.

Owns the container's single asyncio event loop and coordinates:
1. Scheduled page-watch Runs (`bin/run-page-watch`), recording Run lifecycle
   and metrics via a `track_run` context manager backed by SQLite.
2. Supervision of the long-running Telegram bookmark bot (`bin/run-bookmark-bot`).
3. The embedded aiohttp web dashboard and Prometheus `/metrics` server.
"""

import argparse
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
from logging_config import configure_logging
from metrics import LinkusMetrics
from web_server import DEFAULT_WEB_HOST, DEFAULT_WEB_PORT, WebServer

PROJECT_ROOT = Path(__file__).resolve().parent.parent
SCHEDULE_PATH = PROJECT_ROOT / "snapshots" / "schedule.json"
PAGE_WATCH_LOG_PATH = PROJECT_ROOT / "snapshots" / "page-watch.log"
RUN_HISTORY_PATH = PROJECT_ROOT / "snapshots" / RUN_HISTORY_FILENAME
PAGE_WATCH_COMMAND = PROJECT_ROOT / "bin" / "run-page-watch"
FAILURE_NOTIFICATION_COMMAND = PROJECT_ROOT / "bin" / "notify-page-watch-failure"
BOOKMARK_BOT_COMMAND = PROJECT_ROOT / "bin" / "run-bookmark-bot"

PAGE_WATCH_TIMEOUT = dt.timedelta(hours=3)
DEFAULT_STARTUP_DELAY = dt.timedelta(minutes=5)
MISSING_SCHEDULE_RETRY_DELAY = dt.timedelta(seconds=30)
BOOKMARK_BOT_RESTART_DELAY = dt.timedelta(seconds=10)
CHILD_STOP_TIMEOUT = dt.timedelta(seconds=90)
OUTPUT_CHUNK_BYTES = 64 * 1024
PROCESS_LOG_TAIL_LIMIT_BYTES = 32 * 1024
PAGE_WATCH_JOB_TAG = "page-watch"
RETRY_JOB_TAG = "page-watch-retry"
SKIP_PAUSED_FLAG = "--skip-paused"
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
    status: RunStatus = (
      "timed_out" if run.timed_out else ("succeeded" if run.exit_status == 0 else "failed")
    )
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
    self.startup_delay_until: dt.datetime | None = None
    self.paused: bool = history_store.get_supervisor_paused().paused

  def begin_scheduling(self, *, start_immediately: bool = False) -> None:
    """Starts the 5-minute startup wait, or starts immediately unless persisted as paused."""
    if self.paused:
      log.info("Linkus Dinkus is paused; scheduled Runs are disabled")
      return

    if start_immediately:
      if SCHEDULE_PATH.exists():
        self.apply_schedule()
      _ = self.scheduler.once(dt.timedelta(), self.run_scheduled_page_watch, alias="startup page watch")
      self.update_next_run_metric()
      return

    activate_at = dt.datetime.now(self.timezone) + DEFAULT_STARTUP_DELAY
    self.startup_delay_until = activate_at
    self.metrics.set_startup_delay_until(activate_at)
    self.metrics.set_next_run(None)
    _ = self.scheduler.once(
      DEFAULT_STARTUP_DELAY,
      self.complete_startup_delay,
      alias="activate page-watch schedule",
    )
    log.info(
      "waiting before activating the page-watch schedule",
      delay_seconds=round(DEFAULT_STARTUP_DELAY.total_seconds()),
      activate_at=activate_at.isoformat(),
    )

  async def complete_startup_delay(self) -> None:
    """Activates the saved schedule once the startup wait elapses unless paused in the meantime."""
    self.startup_delay_until = None
    self.metrics.set_startup_delay_until(None)

    if self.paused:
      log.info("startup wait elapsed while paused; keeping schedule disabled")
      return

    self._activate_schedule()

  async def set_paused(self, paused: bool) -> None:
    """Persists supervisor pause state, letting any in-flight Run finish while toggling future schedules."""
    paused_at = self.history_store.set_supervisor_paused(paused)
    self.paused = paused
    self.metrics.set_paused(paused, paused_at)

    if paused:
      _ = self.scheduler.delete_jobs(tags={PAGE_WATCH_JOB_TAG})
      _ = self.scheduler.delete_jobs(tags={RETRY_JOB_TAG})
      self.installed_schedule_text = None
      self.metrics.set_next_run(None)
      log.info("paused scheduled page-watch Runs")
      return

    log.info("resumed scheduled page-watch Runs")
    if self.startup_delay_until is None:
      self._activate_schedule()

  def _activate_schedule(self) -> None:
    if SCHEDULE_PATH.exists():
      self.apply_schedule()
    elif not self.page_watch_lock.locked():
      _ = self.scheduler.once(
        dt.timedelta(),
        self.run_scheduled_page_watch,
        tags={RETRY_JOB_TAG},
        alias="initial page watch",
      )
    self.update_next_run_metric()

  async def trigger_page_watch(self) -> bool:
    if self.page_watch_lock.locked():
      return False

    _ = self.scheduler.once(dt.timedelta(), self.run_page_watch, alias="manual page watch")
    return True

  async def run_scheduled_page_watch(self) -> None:
    if self.paused:
      log.info("skipping scheduled page watch because the supervisor is paused")
      return

    await self.run_page_watch()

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
          SKIP_PAUSED_FLAG,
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
    if self.paused or self.startup_delay_until is not None:
      self.metrics.set_next_run(None)
      return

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
    if self.paused or self.startup_delay_until is not None:
      return

    if not SCHEDULE_PATH.exists():
      log.warning(
        "no schedule has been saved yet; retrying the page watch",
        schedule_path=str(SCHEDULE_PATH),
        retry_seconds=MISSING_SCHEDULE_RETRY_DELAY.total_seconds(),
      )
      _ = self.scheduler.once(
        MISSING_SCHEDULE_RETRY_DELAY,
        self.run_scheduled_page_watch,
        tags={RETRY_JOB_TAG},
        alias="page watch retry",
      )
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
          self.run_scheduled_page_watch,
          tags=tags,
          alias="page watch",
        )
      case "daily":
        self.scheduler.daily(
          [self.clock_time(text) for text in job["times"]],
          self.run_scheduled_page_watch,
          tags=tags,
          alias="page watch",
        )
      case "weekly":
        self.scheduler.weekly(
          [WEEKDAY_TRIGGERS[day](self.clock_time(text)) for day in job["days"] for text in job["times"]],
          self.run_scheduled_page_watch,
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


async def run(timezone: ZoneInfo, *, start_immediately: bool = False) -> None:
  stopping = asyncio.Event()
  loop = asyncio.get_running_loop()
  for stop_signal in (signal.SIGTERM, signal.SIGINT):
    loop.add_signal_handler(stop_signal, stopping.set)

  history_store = HistoryStore(RUN_HISTORY_PATH)
  _ = history_store.mark_interrupted_runs_failed()
  _ = history_store.prune_old_runs()

  metrics = LinkusMetrics()
  metrics.hydrate_from_store(history_store)

  service = Service(
    timezone,
    Scheduler(tzinfo=timezone, logger=logging.getLogger("scheduler")),
    history_store,
    metrics,
  )

  web_host = os.environ.get(WEB_HOST_ENVIRONMENT_VARIABLE, DEFAULT_WEB_HOST)
  web_port = int(os.environ.get(WEB_PORT_ENVIRONMENT_VARIABLE, str(DEFAULT_WEB_PORT)))
  web_server = WebServer(
    history_store,
    metrics,
    set_supervisor_paused=service.set_paused,
    host=web_host,
    port=web_port,
    trigger_run=service.trigger_page_watch,
  )
  await web_server.start()
  log.info(
    "Linkus Dinkus is starting",
    timezone=str(timezone),
    project_root=str(PROJECT_ROOT),
    start_immediately=start_immediately,
    paused=service.paused,
  )

  bookmark_bot = asyncio.create_task(service.supervise_bookmark_bot())
  service.begin_scheduling(start_immediately=start_immediately)

  _ = await stopping.wait()
  log.info("Linkus Dinkus is stopping")

  # Cancel scheduled runs first so terminated children are not reported as page-watch failures.
  _ = service.scheduler.delete_jobs()
  _ = bookmark_bot.cancel()
  await service.stop_children()
  await web_server.stop()
  log.info("Linkus Dinkus stopped")


def main() -> None:
  parser = argparse.ArgumentParser(description="Linkus Dinkus container supervisor.")
  _ = parser.add_argument(
    "--start-immediately",
    action="store_true",
    help="Skip the default 5-minute startup wait and start an initial Run immediately (ignored when paused).",
  )
  arguments = parser.parse_args()
  configure_logging()

  asyncio.run(run(ZoneInfo(os.environ["TZ"]), start_immediately=bool(arguments.start_immediately)))


if __name__ == "__main__":
  main()
