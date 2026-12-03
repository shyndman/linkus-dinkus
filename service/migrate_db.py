"""Standalone SQLite migration runner for the Linkus Dinkus run-history database.

Applies numbered `.sql` files from `migrations/` in ascending order and records
the applied version in SQLite's `PRAGMA user_version`. Intended to be run before
starting `service/linkus_service.py` (via `bin/migrate-db` or the container CMD).
"""

import re
import sqlite3
import sys
from pathlib import Path

import structlog

log: structlog.stdlib.BoundLogger = structlog.stdlib.get_logger()

PROJECT_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_DATABASE_PATH = PROJECT_ROOT / "snapshots" / "page-watch.sqlite"
DEFAULT_MIGRATIONS_DIR = PROJECT_ROOT / "migrations"
MIGRATION_FILENAME_PATTERN = re.compile(r"^(\d+)_.*\.sql$")
SQLITE_BUSY_TIMEOUT_MS = 5_000


def discover_migrations(migrations_dir: Path = DEFAULT_MIGRATIONS_DIR) -> list[tuple[int, Path]]:
    """Returns `(version, path)` pairs sorted by ascending migration version."""
    migrations: list[tuple[int, Path]] = []
    for path in migrations_dir.iterdir():
        match = MIGRATION_FILENAME_PATTERN.match(path.name)
        if match is None:
            continue
        migrations.append((int(match.group(1)), path))
    return sorted(migrations, key=lambda item: item[0])


def latest_schema_version(migrations_dir: Path = DEFAULT_MIGRATIONS_DIR) -> int:
    """Returns the highest migration version present in `migrations_dir`."""
    migrations = discover_migrations(migrations_dir)
    if not migrations:
        raise RuntimeError(f"No SQL migration files found in {migrations_dir}")
    return migrations[-1][0]


def migrate_database(
    database_path: Path = DEFAULT_DATABASE_PATH,
    migrations_dir: Path = DEFAULT_MIGRATIONS_DIR,
) -> int:
    """Applies any pending migrations and returns the final schema version."""
    database_path.parent.mkdir(parents=True, exist_ok=True)
    migrations = discover_migrations(migrations_dir)
    if not migrations:
        raise RuntimeError(f"No SQL migration files found in {migrations_dir}")

    connection = sqlite3.connect(database_path, timeout=SQLITE_BUSY_TIMEOUT_MS / 1000)
    try:
        _ = connection.execute("PRAGMA journal_mode = WAL;")
        _ = connection.execute("PRAGMA foreign_keys = ON;")

        version_row = connection.execute("PRAGMA user_version").fetchone()
        current_version = int(version_row[0]) if version_row is not None else 0

        applied = 0
        for version, path in migrations:
            if version <= current_version:
                continue

            sql = path.read_text(encoding="utf-8")
            with connection:
                _ = connection.executescript(sql)
                _ = connection.execute(f"PRAGMA user_version = {version}")

            current_version = version
            applied += 1
            log.info("applied run-history migration", version=version, filename=path.name)

        if applied == 0:
            log.info("run-history database is already up to date", version=current_version)
        return current_version
    finally:
        connection.close()


def main() -> None:
    target = Path(sys.argv[1]) if len(sys.argv) > 1 else DEFAULT_DATABASE_PATH
    _ = migrate_database(target)


if __name__ == "__main__":
    main()
