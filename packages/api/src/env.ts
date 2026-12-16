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
