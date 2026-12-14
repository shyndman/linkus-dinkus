-- Store the resolved Langfuse trace URL on each page-watch Run so the
-- dashboard can deep-link directly to the Run's trace.

ALTER TABLE runs ADD COLUMN trace_url TEXT;
