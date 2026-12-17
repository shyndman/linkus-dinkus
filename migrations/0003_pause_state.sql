-- Persist supervisor global pause state and per-page pause flags across restarts.

CREATE TABLE IF NOT EXISTS supervisor_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  paused INTEGER NOT NULL DEFAULT 0,
  paused_at TEXT
);

INSERT OR IGNORE INTO supervisor_state (id, paused, paused_at) VALUES (1, 0, NULL);

CREATE TABLE IF NOT EXISTS paused_pages (
  slug TEXT PRIMARY KEY,
  url TEXT NOT NULL,
  organization_name TEXT,
  paused_at TEXT NOT NULL
);
