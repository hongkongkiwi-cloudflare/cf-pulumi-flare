export interface Env {
  DB: D1Database;
  BUCKET: R2Bucket;
  BOOTSTRAP_TOKEN?: string;
  ENCRYPTION_MASTER_KEY?: string;
  API_VERSION?: string;
  /** Set to "0" to stop advertising the combined begin-update endpoint. */
  ENABLE_BEGIN_UPDATE?: string;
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
