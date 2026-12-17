export interface Env {
  DB: D1Database;
  BUCKET: R2Bucket;
  BOOTSTRAP_TOKEN?: string;
  ENCRYPTION_MASTER_KEY?: string;
  /** Old master key, accepted only while rotating stack keys. */
  ENCRYPTION_MASTER_KEY_PREVIOUS?: string;
  API_VERSION?: string;
  /** Set to "0" to stop advertising the combined begin-update endpoint. */
  ENABLE_BEGIN_UPDATE?: string;
  /** GitHub token used for workflow_dispatch (deploy and drift). */
  GITHUB_TOKEN?: string;
  /** Default repository for dispatches, owner/name. */
  GITHUB_REPO?: string;
  /** Default workflow file, e.g. pulumi.yml. */
  GITHUB_WORKFLOW?: string;
  /** Branch the workflow runs from. */
  GITHUB_REF?: string;
  /** API base, overridable for tests. Defaults to https://api.github.com. */
  GITHUB_API_URL?: string;
  /** Maximum request body size in bytes (default 90 MiB, clamped to 1-100 MiB). */
  MAX_CHECKPOINT_BYTES?: string;
  /** Audit retention for cleanup; default 90 days, 0 keeps all rows. */
  AUDIT_RETENTION_DAYS?: string;
  /** Delete non-head stack versions older than this; default 0 disables. */
  VERSION_RETENTION_DAYS?: string;
  /** Keep at most this many latest versions per stack plus the head; default 0 disables. */
  VERSION_RETENTION_MAX_VERSIONS?: string;
  /** Age before cleanup deletes unreferenced R2 version objects; default 3600. */
  ORPHAN_GRACE_SECONDS?: string;
  /** R2 objects scanned per cleanup run; default 10000, 0 scans all. */
  CLEANUP_MAX_OBJECTS?: string;
  /** Total webhook delivery attempts before dropping a queued delivery; default 5. */
  WEBHOOK_MAX_ATTEMPTS?: string;
  /** Initial webhook retry delay; default 30. */
  WEBHOOK_RETRY_BASE_SECONDS?: string;
}

export interface Principal {
  tokenId: string;
  login: string;
  org: string;
  role: 'read' | 'write' | 'admin';
  tokenName: string;
}

export interface Variables {
  principal: Principal;
  requestId: string;
}

export interface AppEnv {
  Bindings: Env;
  Variables: Variables;
}
