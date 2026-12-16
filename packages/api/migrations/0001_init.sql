-- Initial schema. Metadata in D1, checkpoint and event payloads in R2.

CREATE TABLE IF NOT EXISTS organizations (
  name TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tokens (
  id TEXT PRIMARY KEY,
  secret_hash TEXT NOT NULL,
  name TEXT NOT NULL,
  login TEXT NOT NULL,
  org TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'write',
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at TEXT
);

CREATE INDEX IF NOT EXISTS tokens_org ON tokens(org);

CREATE TABLE IF NOT EXISTS stacks (
  id TEXT PRIMARY KEY,
  org TEXT NOT NULL,
  project TEXT NOT NULL,
  stack TEXT NOT NULL,
  tags TEXT NOT NULL DEFAULT '{}',
  config TEXT NOT NULL DEFAULT '{}',
  version INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT,
  UNIQUE (org, project, stack)
);

CREATE INDEX IF NOT EXISTS stacks_org ON stacks(org, deleted_at);

CREATE TABLE IF NOT EXISTS stack_versions (
  id TEXT PRIMARY KEY,
  stack_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  key TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size INTEGER NOT NULL,
  update_id TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (stack_id, version)
);

CREATE TABLE IF NOT EXISTS updates (
  id TEXT PRIMARY KEY,
  stack_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  version INTEGER,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  message TEXT,
  environment TEXT,
  actor TEXT,
  result TEXT,
  resource_count INTEGER,
  resource_changes TEXT,
  checkpoint_key TEXT,
  checkpoint_seq INTEGER NOT NULL DEFAULT 0,
  events_key TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS updates_stack ON updates(stack_id, created_at DESC);
CREATE INDEX IF NOT EXISTS updates_version ON updates(stack_id, version);
CREATE INDEX IF NOT EXISTS updates_status ON updates(status);

CREATE TABLE IF NOT EXISTS update_leases (
  update_id TEXT PRIMARY KEY,
  stack_id TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  closed_at TEXT
);

CREATE INDEX IF NOT EXISTS leases_stack ON update_leases(stack_id, closed_at);

-- One open update per stack. Lease closes on completion or expiry sweep.
CREATE UNIQUE INDEX IF NOT EXISTS leases_one_open
  ON update_leases(stack_id) WHERE closed_at IS NULL;

CREATE TABLE IF NOT EXISTS stack_keys (
  stack_id TEXT PRIMARY KEY,
  wrapped_key TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit (
  id TEXT PRIMARY KEY,
  org TEXT NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  subject TEXT,
  detail TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS audit_org ON audit(org, created_at DESC);
