"""Tests for HistoryStore, LinkusMetrics, and the aiohttp WebServer."""

import datetime as dt
import re
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path

from aiohttp.test_utils import TestClient, TestServer

PROJECT_ROOT = Path(__file__).resolve().parent.parent
SERVICE_DIR = PROJECT_ROOT / "service"
if str(SERVICE_DIR) not in sys.path:
  sys.path.insert(0, str(SERVICE_DIR))

from history_store import HistoryStore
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

      server = WebServer(store, metrics, langfuse_base_url="https://langfuse.example/")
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

      server = WebServer(store, metrics, trigger_run=fake_trigger)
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

      unconfigured_server = WebServer(store, metrics)
      async with TestClient(TestServer(unconfigured_server.build_app())) as client:
        unavailable = await client.post("/runs/trigger")
        self.assertEqual(unavailable.status, 503)


if __name__ == "__main__":
  _ = unittest.main()
