"""Tests for HistoryStore, LinkusMetrics, and the aiohttp WebServer."""

import datetime as dt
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
from web_server import WebServer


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
                "wrap-up",
                "gemini-test",
                200,
                50,
                900,
                finished,
            ),
        )
        _ = conn.execute(
            "UPDATE runs SET page_count = 1, succeeded_count = 0, failed_count = 1, changed_count = 0 WHERE id = ?",
            ("run-abc12345",),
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

            server = WebServer(store, metrics)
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

                run_resp = await client.get("/runs/run-abc12345")
                self.assertEqual(run_resp.status, 200)
                run_html = await run_resp.text()
                self.assertIn("Selector timeout", run_html)
                self.assertIn("<details>", run_html)
                self.assertIn("Stack trace", run_html)
                self.assertIn("fatal process tail", run_html)
                self.assertIn("gemini-test", run_html)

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


if __name__ == "__main__":
    unittest.main()
