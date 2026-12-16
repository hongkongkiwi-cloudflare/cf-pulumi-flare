/**
 * Wire types mirroring the Pulumi CLI's apitype package. Only the fields the CLI
 * reads or writes are represented; unknown fields are preserved where state is
 * stored opaquely.
 */

export type UpdateKind = 'update' | 'preview' | 'refresh' | 'destroy' | 'import';

export type UpdateStatus =
  'not started' | 'requested' | 'running' | 'failed' | 'succeeded' | 'cancelled' | 'awaiting';

export type UpdateResult = 'not-started' | 'in-progress' | 'succeeded' | 'failed' | 'awaiting';

export interface UserResponse {
  githubLogin: string;
  name: string;
  email: string;
  organizations: Array<{ githubLogin: string; name: string }>;
  tokenInfo: { name: string; organization?: string };
}

export interface UntypedDeployment {
  version?: number;
  features?: string[];
  deployment?: unknown;
}

export interface StackSummary {
  id: string;
  orgName: string;
  projectName: string;
  stackName: string;
  lastUpdate?: number;
  resourceCount?: number;
}

export interface StackConfig {
  environment?: string;
  secretsProvider?: string;
  encryptedKey?: string;
  encryptionSalt?: string;
}

export interface StackResponse {
  id: string;
  orgName: string;
  projectName: string;
  stackName: string;
  activeUpdate: string;
  tags: Record<string, string>;
  config?: StackConfig;
  version: number;
}

export interface ConfigValue {
  string?: string;
  object?: boolean;
  secret?: boolean;
}

export interface UpdateInfo {
  kind: UpdateKind;
  startTime: number;
  message: string;
  environment: Record<string, string>;
  config: Record<string, ConfigValue>;
  result: UpdateResult;
  endTime: number;
  version: number;
  resourceChanges?: Record<string, number>;
  resourceCount?: number;
}

export interface BeginUpdateRequest {
  updateKind: UpdateKind;
  program?: {
    name?: string;
    runtime?: string;
    main?: string;
    description?: string;
    config?: Record<string, ConfigValue>;
    options?: { dryRun?: boolean };
    metadata?: { message?: string; environment?: Record<string, string> };
  };
  startUpdateRequest?: { tags?: Record<string, string> };
}

export interface BeginUpdateResponse {
  updateID: string;
  version: number;
  token: string;
  tokenExpiration: number;
  deployment?: UntypedDeployment;
  stack: StackResponse;
  requiredPolicies?: unknown[];
  messages?: unknown[];
}

export interface StartUpdateResponse {
  version: number;
  token: string;
  tokenExpiration: number;
}

export interface CompleteUpdateRequest {
  status: UpdateStatus;
  outputs?: Record<string, unknown>;
  secretsProviders?: unknown;
}

export interface PatchCheckpointRequest {
  isInvalid?: boolean;
  version?: number;
  features?: string[];
  deployment?: unknown;
}

export interface EngineEventBatch {
  events?: unknown[];
}

export interface RenewLeaseRequest {
  token?: string;
  duration?: number;
}

export interface EncryptValueRequest {
  plaintext: string;
}

export interface EncryptValueResponse {
  ciphertext: string;
}

export interface BatchEncryptRequest {
  plaintexts: string[];
}

export interface BatchEncryptResponse {
  ciphertexts: string[];
}

export interface DecryptValueRequest {
  ciphertext: string;
}

export interface DecryptValueResponse {
  plaintext: string;
}

export interface DecryptValueBatchRequest {
  ciphertexts: string[];
}

export interface DecryptValueBatchResponse {
  /** Keyed by the exact base64 ciphertext string from the request. */
  plaintexts: Record<string, string>;
}

export interface CapabilityConfig {
  capability: string;
  version?: number;
  configuration?: unknown;
}

export interface CapabilitiesResponse {
  capabilities: CapabilityConfig[];
}
