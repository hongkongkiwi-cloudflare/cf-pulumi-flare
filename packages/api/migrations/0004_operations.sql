-- v0.2: webhook delivery retries and incremental cleanup cursor.

CREATE TABLE IF NOT EXISTS webhooks (
  id TEXT PRIMARY KEY,
  org TEXT NOT NULL,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  secret TEXT NOT NULL,
  events TEXT NOT NULL,
  project TEXT NOT NULL DEFAULT '*',
  stack TEXT NOT NULL DEFAULT '*',
  created_at TEXT NOT NULL,
  last_delivery_at TEXT,
  last_status INTEGER,
  last_error TEXT
);

CREATE INDEX IF NOT EXISTS webhooks_org ON webhooks(org);

CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id TEXT PRIMARY KEY,
  webhook_id TEXT NOT NULL,
  event TEXT NOT NULL,
  payload TEXT NOT NULL,
  attempts INTEGER NOT NULL,
  next_attempt_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_status INTEGER,
  last_error TEXT
);

CREATE INDEX IF NOT EXISTS webhook_deliveries_due ON webhook_deliveries(next_attempt_at);
CREATE INDEX IF NOT EXISTS webhook_deliveries_webhook ON webhook_deliveries(webhook_id);

CREATE TABLE IF NOT EXISTS cleanup_state (
  name TEXT PRIMARY KEY,
  cursor TEXT,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS stack_versions_key ON stack_versions(key);
