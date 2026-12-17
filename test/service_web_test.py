"""Tests for HistoryStore, LinkusMetrics, and the aiohttp WebServer."""

import asyncio
import datetime as dt
import logging
import re
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock
from zoneinfo import ZoneInfo

from aiohttp.test_utils import TestClient, TestServer
from scheduler.asyncio import Scheduler

PROJECT_ROOT = Path(__file__).resolve().parent.parent
SERVICE_DIR = PROJECT_ROOT / "service"
if str(SERVICE_DIR) not in sys.path:
  sys.path.insert(0, str(SERVICE_DIR))

import linkus_service
from history_store import HistoryStore
from linkus_service import PAGE_WATCH_JOB_TAG, Service
from metrics import LinkusMetrics
from migrate_db import migrate_database
from web_server import (
  WebServer,
  format_duration_ms,
  format_intcomma,
  format_short_url,
  format_status_label,
  format_utc_timestamp,
)


def _seed_sample_data(store: HistoryStore) -> None:
  now = dt.datetime.now(dt.UTC)
  started = (now - dt.timedelta(minutes=2)).isoformat()
  finished = (now - dt.timedelta(minutes=1)).isoformat()

  store.start_run("run-abc12345", started)
  with sqlite3.connect(store.database_path) as conn:
    _ = conn.execute(
      """
            INSERT INTO page_checks (
                run_id, url, slug, organization_name, started_at, finished_at,
                duration_ms, attempts, outcome, judgment_state,
                consecutive_failures, incident_active,
                error_message, error_stack, log_excerpt
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
      (
        "run-abc12345",
        "https://acme.example/jobs",
        "acme-example-jobs",
        "Acme Corp",
        started,
        finished,
        4200,
        3,
        "failed",
        None,
        6,
        1,
        "Selector timeout",
        "Error: Selector timeout\n    at watchUrl (watch-urls.ts:42:9)",
        "error acme-example-jobs timeout",
      ),
    )
    _ = conn.execute(
      """
            INSERT INTO llm_calls (
                run_id, page_slug, purpose, model,
                input_tokens, output_tokens, duration_ms, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
      (
        "run-abc12345",
        None,
        "judge",
        "gemini-test",
        200,
        50,
        900,
        finished,
      ),
    )
    _ = conn.execute(
      "UPDATE runs SET page_count = 1, succeeded_count = 0, failed_count = 1, changed_count = 0, trace_url = ? WHERE id = ?",
      ("https://langfuse.example/project/proj-1/traces/trace-abc", "run-abc12345"),
    )

  store.finish_run("run-abc12345", finished, 60_000, "failed", 1, "fatal process tail")


async def _noop_set_paused(_paused: bool) -> None:
  return None


class ServiceWebTests(unittest.IsolatedAsyncioTestCase):
  def test_unmigrated_database_fails_fatally(self) -> None:
    with tempfile.TemporaryDirectory() as tmpdir:
      db_path = Path(tmpdir) / "page-watch.sqlite"
      with self.assertRaisesRegex(RuntimeError, "does not exist"):
        _ = HistoryStore(db_path)

      sqlite3.connect(db_path).close()
      with self.assertRaisesRegex(RuntimeError, "schema version mismatch"):
        _ = HistoryStore(db_path)

  async def test_dashboard_metrics_and_healthz(self) -> None:
    with tempfile.TemporaryDirectory() as tmpdir:
      db_path = Path(tmpdir) / "page-watch.sqlite"
      _ = migrate_database(db_path)
      store = HistoryStore(db_path)
      _seed_sample_data(store)

      metrics = LinkusMetrics()
      metrics.hydrate_from_store(store)

      run_record, page_checks, llm_calls = store.get_run("run-abc12345")
      assert run_record is not None
      log_fields = metrics.record_run_finished(
        run_record,
        page_checks,
        llm_calls,
        store.list_page_summaries(),
      )
      self.assertEqual(log_fields.active_incidents, 1)
      self.assertEqual(log_fields.llm_input_tokens, 200)
      self.assertEqual(log_fields.llm_output_tokens, 50)

      server = WebServer(
        store,
        metrics,
        set_supervisor_paused=_noop_set_paused,
        langfuse_base_url="https://langfuse.example/",
      )
      async with TestClient(TestServer(server.build_app())) as client:
        health = await client.get("/healthz")
        self.assertEqual(health.status, 200)
        self.assertEqual(await health.json(), {"status": "ok"})

        overview = await client.get("/")
        self.assertEqual(overview.status, 200)
        overview_html = await overview.text()
        self.assertIn("Acme Corp", overview_html)
        self.assertIn("Active Page Incidents", overview_html)
        self.assertIn("run-abc1", overview_html)
        self.assertIn('href="https://langfuse.example"', overview_html)
        self.assertIn('href="https://langfuse.example/project/proj-1/traces/trace-abc"', overview_html)

        run_resp = await client.get("/runs/run-abc12345")
        self.assertEqual(run_resp.status, 200)
        run_html = await run_resp.text()
        self.assertIn("Selector timeout", run_html)
        self.assertIn("<details>", run_html)
        self.assertIn("Stack trace", run_html)
        self.assertIn("fatal process tail", run_html)
        self.assertIn("gemini-test", run_html)
        self.assertIn("Open in Langfuse", run_html)
        self.assertIn('href="https://langfuse.example/project/proj-1/traces/trace-abc"', run_html)

        page_resp = await client.get("/pages/acme-example-jobs")
        self.assertEqual(page_resp.status, 200)
        page_html = await page_resp.text()
        self.assertIn("Acme Corp", page_html)
        self.assertIn("<details>", page_html)

        missing_run = await client.get("/runs/does-not-exist")
        self.assertEqual(missing_run.status, 404)

        metrics_resp = await client.get("/metrics")
        self.assertEqual(metrics_resp.status, 200)
        metrics_text = await metrics_resp.text()
        self.assertIn("linkus_runs_total", metrics_text)
        self.assertIn("linkus_active_incidents 1.0", metrics_text)
        self.assertIn("linkus_llm_tokens_total", metrics_text)

        # Verify grayscale/light-only chrome and every static asset resolves cleanly.
        self.assertNotIn("theme-toggle-btn", overview_html)
        self.assertNotIn("brand-dot", overview_html)
        self.assertIn("badge-incident", overview_html)

        missing_html = await missing_run.text()
        all_html = f"{overview_html}\n{run_html}\n{page_html}\n{missing_html}"
        static_paths = sorted(set(re.findall(r'src="(/static/images/[^"]+)"', all_html)))
        expected_images = sorted(
          f"/static/images/{p.name}" for p in (SERVICE_DIR / "static" / "images").glob("*.webp")
        )
        self.assertEqual(len(expected_images), 17)
        self.assertEqual(static_paths, expected_images)
        for path in static_paths:
          asset_resp = await client.get(path)
          self.assertEqual(asset_resp.status, 200, f"Expected 200 for {path}")
          self.assertEqual(asset_resp.content_type, "image/webp", f"Unexpected MIME type for {path}")
          self.assertGreater(len(await asset_resp.read()), 0)

        for static_file in (
          "/static/layout.css",
          "/static/components.css",
          "/static/artwork.css",
          "/static/dashboard.js",
        ):
          static_resp = await client.get(static_file)
          self.assertEqual(static_resp.status, 200, f"Expected 200 for {static_file}")
          self.assertGreater(len(await static_resp.read()), 0)

        missing_static = await client.get("/static/images/does-not-exist.webp")
        self.assertEqual(missing_static.status, 404)

  def test_prune_old_runs(self) -> None:
    with tempfile.TemporaryDirectory() as tmpdir:
      db_path = Path(tmpdir) / "page-watch.sqlite"
      _ = migrate_database(db_path)
      store = HistoryStore(db_path)
      old_ts = (dt.datetime.now(dt.UTC) - dt.timedelta(days=45)).isoformat()
      recent_ts = dt.datetime.now(dt.UTC).isoformat()

      store.start_run("old-run", old_ts)
      store.start_run("recent-run", recent_ts)

      deleted = store.prune_old_runs(retention_days=30)
      self.assertEqual(deleted, 1)
      runs = store.list_recent_runs()
      self.assertEqual([r.id for r in runs], ["recent-run"])

  def test_formatting_helpers(self) -> None:
    self.assertEqual(format_duration_ms(None), "—")
    self.assertEqual(format_duration_ms(420), "420 ms")
    self.assertEqual(format_duration_ms(12_340), "12.3 s")
    self.assertEqual(format_duration_ms(245_000), "4m 5s")
    self.assertEqual(format_duration_ms(4_500_000), "1h 15m")

    self.assertEqual(format_intcomma(None), "—")
    self.assertEqual(format_intcomma(19260), "19,260")

    self.assertEqual(format_status_label("timed_out"), "Timed out")
    self.assertEqual(format_status_label("succeeded"), "Succeeded")
    self.assertEqual(format_status_label(None), "—")

    long_url = (
      "https://www.natureunited.ca/about-us/careers/"
      "?gad_source=1&gclid=CjwKCAjwifjvBhBKEiwAyx4K9nt-cq4i81OeryB8v67QbNGN5uiLhdfMTdwYe"
    )
    shortened = format_short_url(long_url)
    self.assertEqual(shortened, "natureunited.ca/about-us/careers?…")
    self.assertEqual(format_utc_timestamp("2026-12-13T22:46:10+00:00"), "2026-12-13 22:46 UTC")
    self.assertEqual(format_utc_timestamp(None), "—")

  async def test_adjacent_runs_trigger_and_styled_404(self) -> None:
    with tempfile.TemporaryDirectory() as tmpdir:
      db_path = Path(tmpdir) / "page-watch.sqlite"
      _ = migrate_database(db_path)
      store = HistoryStore(db_path)

      base = dt.datetime(2026, 12, 13, 12, 0, tzinfo=dt.UTC)
      for idx, run_id in enumerate(["run-older-1", "run-middle-2", "run-newer-3"]):
        ts = (base + dt.timedelta(hours=idx)).isoformat()
        store.start_run(run_id, ts)
        store.finish_run(run_id, ts, 1000, "succeeded", 0, None)

      self.assertEqual(store.get_adjacent_run_ids("run-middle-2"), ("run-older-1", "run-newer-3"))
      self.assertEqual(store.get_adjacent_run_ids("run-older-1"), (None, "run-middle-2"))
      self.assertEqual(store.get_adjacent_run_ids("run-newer-3"), ("run-middle-2", None))

      metrics = LinkusMetrics()
      metrics.hydrate_from_store(store)

      trigger_results = [True, False]

      async def fake_trigger() -> bool:
        return trigger_results.pop(0)

      server = WebServer(
        store,
        metrics,
        set_supervisor_paused=_noop_set_paused,
        trigger_run=fake_trigger,
      )
      async with TestClient(TestServer(server.build_app())) as client:
        mid_resp = await client.get("/runs/run-middle-2")
        self.assertEqual(mid_resp.status, 200)
        mid_html = await mid_resp.text()
        self.assertIn("/runs/run-older-1", mid_html)
        self.assertIn("/runs/run-newer-3", mid_html)

        missing_page = await client.get("/pages/does-not-exist")
        self.assertEqual(missing_page.status, 404)
        missing_html = await missing_page.text()
        self.assertIn("Page not found", missing_html)
        self.assertIn("Back to Overview", missing_html)

        trig1 = await client.post("/runs/trigger", allow_redirects=False)
        self.assertEqual(trig1.status, 303)
        self.assertEqual(trig1.headers["Location"], "/?triggered=1")

        trig2 = await client.post("/runs/trigger", allow_redirects=False)
        self.assertEqual(trig2.status, 303)
        self.assertEqual(trig2.headers["Location"], "/?already_running=1")

        flash_resp = await client.get("/?triggered=1")
        self.assertEqual(flash_resp.status, 200)
        self.assertIn("Manual Run started", await flash_resp.text())

      unconfigured_server = WebServer(store, metrics, set_supervisor_paused=_noop_set_paused)
      async with TestClient(TestServer(unconfigured_server.build_app())) as client:
        unavailable = await client.post("/runs/trigger")
        self.assertEqual(unavailable.status, 503)

  async def test_pause_persistence_dashboard_and_metrics(self) -> None:
    with tempfile.TemporaryDirectory() as tmpdir:
      db_path = Path(tmpdir) / "page-watch.sqlite"
      _ = migrate_database(db_path)
      store = HistoryStore(db_path)
      _seed_sample_data(store)

      metrics = LinkusMetrics()
      metrics.hydrate_from_store(store)
      service = Service(
        ZoneInfo("America/Toronto"),
        Scheduler(tzinfo=ZoneInfo("America/Toronto"), logger=logging.getLogger("test.scheduler")),
        store,
        metrics,
      )
      server = WebServer(
        store,
        metrics,
        set_supervisor_paused=service.set_paused,
        trigger_run=service.trigger_page_watch,
      )

      async with TestClient(TestServer(server.build_app())) as client:
        pause_sup = await client.post("/supervisor/pause", allow_redirects=False)
        self.assertEqual(pause_sup.status, 303)
        self.assertEqual(pause_sup.headers["Location"], "/?paused=1")

        overview = await client.get("/?paused=1")
        overview_html = await overview.text()
        self.assertIn("Scheduled Runs paused", overview_html)
        self.assertIn("Resume", overview_html)
        # Manual Run now remains enabled even while scheduled runs are paused.
        trigger_match = re.search(
          r'action="/runs/trigger".*?<button([^>]*)>\s*Run now\s*</button>',
          overview_html,
          re.DOTALL,
        )
        self.assertIsNotNone(trigger_match)
        assert trigger_match is not None
        self.assertNotIn("disabled", trigger_match.group(1))

        pause_page = await client.post(
          "/pages/acme-example-jobs/pause",
          data={"return_to": "/"},
          allow_redirects=False,
        )
        self.assertEqual(pause_page.status, 303)
        self.assertEqual(pause_page.headers["Location"], "/?page_paused=acme-example-jobs")

        overview_after_page = await client.get("/?page_paused=acme-example-jobs")
        overview_after_html = await overview_after_page.text()
        # Paused incident pages remain in Active Page Incidents with a Paused badge.
        self.assertIn("Active Page Incidents", overview_after_html)
        self.assertIn("Paused Acme Corp", overview_after_html)
        self.assertIn('data-filter="paused"', overview_after_html)

        page_detail = await client.get("/pages/acme-example-jobs")
        page_html = await page_detail.text()
        self.assertIn("Page incident", page_html)
        self.assertIn("Paused", page_html)
        self.assertIn("/pages/acme-example-jobs/resume", page_html)

        missing_pause = await client.post("/pages/does-not-exist/pause")
        self.assertEqual(missing_pause.status, 404)

        metrics_text = await (await client.get("/metrics")).text()
        self.assertIn("linkus_paused 1.0", metrics_text)
        self.assertIn("linkus_paused_pages 1.0", metrics_text)
        self.assertIn("linkus_active_incidents 1.0", metrics_text)
        self.assertIn("linkus_next_run_timestamp_seconds 0.0", metrics_text)

        # Even if retention prunes all historical runs for a paused page, it remains visible and resumable.
        _ = store.prune_old_runs(retention_days=0)
        pruned_overview = await (await client.get("/")).text()
        self.assertIn("Acme Corp", pruned_overview)
        self.assertIn("/pages/acme-example-jobs/resume", pruned_overview)
        pruned_detail = await client.get("/pages/acme-example-jobs")
        self.assertEqual(pruned_detail.status, 200)
        self.assertIn("No checks in retention window", await pruned_detail.text())

        # Resume page from its detail page redirects back to detail page.
        resume_page = await client.post(
          "/pages/acme-example-jobs/resume",
          allow_redirects=False,
        )
        self.assertEqual(resume_page.status, 303)
        self.assertEqual(resume_page.headers["Location"], "/pages/acme-example-jobs?resumed=1")

      # Persisted state survives restart into a fresh store and metrics instance.
      restarted_store = HistoryStore(db_path)
      self.assertTrue(restarted_store.get_supervisor_paused().paused)
      self.assertEqual(restarted_store.list_paused_page_slugs(), set())
      restarted_metrics = LinkusMetrics()
      restarted_metrics.hydrate_from_store(restarted_store)
      self.assertTrue(restarted_metrics.snapshot().paused)

  async def test_supervisor_startup_delay_and_pause_lifecycle(self) -> None:
    with tempfile.TemporaryDirectory() as tmpdir:
      db_path = Path(tmpdir) / "page-watch.sqlite"
      schedule_path = Path(tmpdir) / "schedule.json"
      schedule_path.write_text('{"jobs":[{"kind":"cyclic","intervalMinutes":30}]}\n', encoding="utf-8")
      _ = migrate_database(db_path)
      store = HistoryStore(db_path)
      metrics = LinkusMetrics()
      metrics.hydrate_from_store(store)
      tz = ZoneInfo("America/Toronto")

      with mock.patch.object(linkus_service, "SCHEDULE_PATH", schedule_path):
        # Default startup waits before activating schedule (no immediate Run, no active jobs yet).
        service = Service(
          tz,
          Scheduler(tzinfo=tz, logger=logging.getLogger("test.scheduler")),
          store,
          metrics,
        )
        service.begin_scheduling(start_immediately=False)
        self.assertIsNotNone(metrics.snapshot().startup_delay_until)
        self.assertIsNone(metrics.snapshot().next_run_at)
        self.assertEqual([j for j in service.scheduler.jobs if PAGE_WATCH_JOB_TAG in j.tags], [])

        # Completing startup delay activates schedule without running an extra startup Run.
        await service.complete_startup_delay()
        self.assertIsNone(metrics.snapshot().startup_delay_until)
        self.assertIsNotNone(metrics.snapshot().next_run_at)
        self.assertEqual(len([j for j in service.scheduler.jobs if PAGE_WATCH_JOB_TAG in j.tags]), 1)

        # Pausing mid-run lets the in-flight run finish, clears schedule, and allows manual Run now.
        run_started = asyncio.Event()
        allow_finish = asyncio.Event()
        completed_runs = 0

        async def fake_run_logged() -> int:
          nonlocal completed_runs
          run_started.set()
          _ = await allow_finish.wait()
          completed_runs += 1
          return 0

        with mock.patch.object(service, "run_logged_page_watch", side_effect=fake_run_logged):
          in_flight = asyncio.create_task(service.run_scheduled_page_watch())
          _ = await run_started.wait()
          await service.set_paused(True)
          self.assertEqual([j for j in service.scheduler.jobs if PAGE_WATCH_JOB_TAG in j.tags], [])
          self.assertIsNone(metrics.snapshot().next_run_at)

          allow_finish.set()
          await in_flight
          self.assertEqual(completed_runs, 1)
          # Finishing the run while paused must not reinstall the schedule.
          self.assertEqual([j for j in service.scheduler.jobs if PAGE_WATCH_JOB_TAG in j.tags], [])

          # Scheduled runs are skipped while paused, but manual Run now still executes without unpausing.
          await service.run_scheduled_page_watch()
          self.assertEqual(completed_runs, 1)
          await service.run_page_watch()
          self.assertEqual(completed_runs, 2)
          self.assertTrue(service.paused)

        # Persisted pause beats --start-immediately on restart.
        restarted_metrics = LinkusMetrics()
        restarted_metrics.hydrate_from_store(store)
        restarted = Service(
          tz,
          Scheduler(tzinfo=tz, logger=logging.getLogger("test.scheduler")),
          store,
          restarted_metrics,
        )
        restarted.begin_scheduling(start_immediately=True)
        self.assertTrue(restarted.paused)
        self.assertEqual(list(restarted.scheduler.jobs), [])

        # Resuming re-arms the saved schedule without scheduling an immediate catch-up Run.
        await restarted.set_paused(False)
        self.assertFalse(restarted.paused)
        self.assertEqual(
          len([j for j in restarted.scheduler.jobs if PAGE_WATCH_JOB_TAG in j.tags]),
          1,
        )
        self.assertEqual(len(list(restarted.scheduler.jobs)), 1)

        _ = service.scheduler.delete_jobs()
        _ = restarted.scheduler.delete_jobs()


if __name__ == "__main__":
  _ = unittest.main()
