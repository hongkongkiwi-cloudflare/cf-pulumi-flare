-- Optional GitHub Actions automation per stack (deploy dispatch and drift checks).
ALTER TABLE stacks ADD COLUMN deploy_repo TEXT;
ALTER TABLE stacks ADD COLUMN deploy_workflow TEXT;
ALTER TABLE stacks ADD COLUMN drift_enabled INTEGER NOT NULL DEFAULT 0;
ALTER TABLE stacks ADD COLUMN drift_status TEXT;
ALTER TABLE stacks ADD COLUMN drift_checked_at TEXT;
ALTER TABLE stacks ADD COLUMN drift_summary TEXT;

CREATE TABLE IF NOT EXISTS dispatches (
  id TEXT PRIMARY KEY,
  stack_id TEXT NOT NULL,
  command TEXT NOT NULL,
  repo TEXT NOT NULL,
  workflow TEXT NOT NULL,
  ref TEXT NOT NULL,
  status TEXT NOT NULL,
  requested_by TEXT NOT NULL,
  detail TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS dispatches_stack ON dispatches(stack_id, created_at DESC);
