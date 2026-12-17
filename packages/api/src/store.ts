import { newId } from './lib/ids';
import type { StackConfig, StackResponse, StackSummary, UpdateInfo, UpdateKind } from './types';

export interface StackRow {
  id: string;
  org: string;
  project: string;
  stack: string;
  tags: string;
  config: string;
  version: number;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

export interface UpdateRowDb {
  id: string;
  stack_id: string;
  kind: string;
  status: string;
  version: number | null;
  started_at: string;
  finished_at: string | null;
  message: string | null;
  environment: string | null;
  actor: string | null;
  result: string | null;
  resource_count: number | null;
  resource_changes: string | null;
  checkpoint_key: string | null;
  checkpoint_seq: number;
  events_key: string | null;
  dry_run: number;
  created_at: string;
}

export const UPDATE_KINDS: UpdateKind[] = ['update', 'preview', 'refresh', 'destroy', 'import'];

export function isUpdateKind(value: string): value is UpdateKind {
  return (UPDATE_KINDS as string[]).includes(value);
}

export async function findStack(
  db: D1Database,
  org: string,
  project: string,
  stack: string,
  includeDeleted = false,
): Promise<StackRow | null> {
  const sql = includeDeleted
    ? 'SELECT * FROM stacks WHERE org = ? AND project = ? AND stack = ?'
    : 'SELECT * FROM stacks WHERE org = ? AND project = ? AND stack = ? AND deleted_at IS NULL';
  return db.prepare(sql).bind(org, project, stack).first<StackRow>();
}

export function parseJson<T>(value: string | null, fallback: T): T {
  if (!value) {
    return fallback;
  }
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

export function toStackResponse(row: StackRow): StackResponse {
  const config = parseJson<StackConfig>(row.config, {});
  const hasConfig = Object.keys(config).length > 0;
  return {
    id: row.id,
    orgName: row.org,
    projectName: row.project,
    stackName: row.stack,
    activeUpdate: '',
    tags: parseJson<Record<string, string>>(row.tags, {}),
    ...(hasConfig ? { config } : {}),
    version: row.version,
  };
}

export function toStackSummary(
  row: StackRow,
  lastUpdate?: number,
  resourceCount?: number,
): StackSummary {
  return {
    id: row.id,
    orgName: row.org,
    projectName: row.project,
    stackName: row.stack,
    ...(lastUpdate ? { lastUpdate: Math.floor(lastUpdate / 1000) } : {}),
    ...(resourceCount ? { resourceCount } : {}),
  };
}

export function toUpdateInfo(row: UpdateRowDb): UpdateInfo {
  const inProgress = row.status === 'running' || row.status === 'requested';
  let result: UpdateInfo['result'] = (row.result as UpdateInfo['result']) ?? 'failed';
  if (row.status === 'not started') {
    result = 'not-started';
  } else if (inProgress) {
    result = 'in-progress';
  } else if (!row.result) {
    result =
      row.status === 'succeeded' ? 'succeeded' : row.status === 'awaiting' ? 'awaiting' : 'failed';
  }
  return {
    kind: row.kind as UpdateKind,
    startTime: Math.floor((Date.parse(row.started_at) || 0) / 1000),
    message: row.message ?? '',
    environment: parseJson<Record<string, string>>(row.environment, {}),
    config: {},
    result,
    endTime: row.finished_at ? Math.floor(Date.parse(row.finished_at) / 1000) : 0,
    version: row.version ?? 0,
    resourceChanges: parseJson<Record<string, number>>(row.resource_changes, {}),
    resourceCount: row.resource_count ?? 0,
  };
}

export async function audit(
  db: D1Database,
  org: string,
  actor: string,
  action: string,
  subject: string,
  detail: unknown,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO audit (id, org, actor, action, subject, detail, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      newId(),
      org,
      actor,
      action,
      subject,
      JSON.stringify(detail ?? {}),
      new Date().toISOString(),
    )
    .run();
}

export function updateUserId(): string {
  return newId();
}
