import type { Env } from '../env';
import { nowIso } from './ids';
import { nonNegativeInt } from './limits';
import { retryPendingWebhooks } from './webhooks';

const ORPHAN_SCAN_STATE = 'orphan_scan';
const REFERENCE_QUERY_CHUNK = 100;
const VERSION_DELETE_BATCH = 500;

export interface CleanupReport {
  expiredLeases: number;
  expiredAudit: number;
  expiredVersions: number;
  retriedWebhooks: number;
  orphanObjects: number;
  scannedObjects: number;
  orphanScanComplete: boolean;
}

async function countRows(db: D1Database, sql: string, ...bind: unknown[]): Promise<number> {
  const row = await db
    .prepare(sql)
    .bind(...bind)
    .first<{ count: number }>();
  return row?.count ?? 0;
}

async function pruneVersions(env: Env, days: number, maxVersions: number): Promise<number> {
  if (days === 0 && maxVersions === 0) {
    return 0;
  }
  const cutoff = days > 0 ? new Date(Date.now() - days * 86_400_000).toISOString() : null;
  let removed = 0;
  for (;;) {
    const conditions: string[] = [];
    const params: unknown[] = [];
    if (cutoff) {
      conditions.push('created_at < ?');
      params.push(cutoff);
    }
    if (maxVersions > 0) {
      conditions.push('rn > ?');
      params.push(maxVersions);
    }
    const sql = `SELECT id, key FROM (
        SELECT v.id AS id, v.key AS key, v.version AS version, v.created_at AS created_at,
               s.version AS head_version,
               ROW_NUMBER() OVER (PARTITION BY v.stack_id ORDER BY v.version DESC) AS rn
          FROM stack_versions v
          JOIN stacks s ON s.id = v.stack_id
      )
      WHERE version <> head_version AND (${conditions.join(' OR ')})
      ORDER BY id LIMIT ?`;
    params.push(VERSION_DELETE_BATCH);
    const { results } = await env.DB.prepare(sql)
      .bind(...params)
      .all<{ id: string; key: string }>();
    if (results.length === 0) {
      break;
    }
    const placeholders = results.map(() => '?').join(',');
    await env.DB.prepare(`DELETE FROM stack_versions WHERE id IN (${placeholders})`)
      .bind(...results.map((row) => row.id))
      .run();
    try {
      await env.BUCKET.delete(results.map((row) => row.key));
    } catch (error) {
      console.error('failed to delete expired stack versions from R2', error);
    }
    removed += results.length;
    if (results.length < VERSION_DELETE_BATCH) {
      break;
    }
  }
  return removed;
}

async function loadCursor(db: D1Database): Promise<string | null> {
  const row = await db
    .prepare('SELECT cursor FROM cleanup_state WHERE name = ?')
    .bind(ORPHAN_SCAN_STATE)
    .first<{ cursor: string | null }>();
  return row?.cursor ?? null;
}

async function saveCursor(db: D1Database, cursor: string | null): Promise<void> {
  await db
    .prepare(
      `INSERT INTO cleanup_state (name, cursor, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET cursor = excluded.cursor, updated_at = excluded.updated_at`,
    )
    .bind(ORPHAN_SCAN_STATE, cursor, nowIso())
    .run();
}

async function referencedKeys(db: D1Database, keys: string[]): Promise<Set<string>> {
  const referenced = new Set<string>();
  for (let index = 0; index < keys.length; index += REFERENCE_QUERY_CHUNK) {
    const chunk = keys.slice(index, index + REFERENCE_QUERY_CHUNK);
    const placeholders = chunk.map(() => '?').join(',');
    const { results } = await db
      .prepare(`SELECT DISTINCT key FROM stack_versions WHERE key IN (${placeholders})`)
      .bind(...chunk)
      .all<{ key: string }>();
    for (const row of results) {
      referenced.add(row.key);
    }
  }
  return referenced;
}

export async function runCleanup(env: Env): Promise<CleanupReport> {
  const db = env.DB;
  const now = nowIso();

  const expiredLeases = await countRows(
    db,
    'SELECT COUNT(*) AS count FROM update_leases WHERE closed_at IS NULL AND expires_at <= ?',
    now,
  );
  if (expiredLeases > 0) {
    await db
      .prepare('UPDATE update_leases SET closed_at = ? WHERE closed_at IS NULL AND expires_at <= ?')
      .bind(now, now)
      .run();
  }

  const auditDays = nonNegativeInt(env.AUDIT_RETENTION_DAYS, 90);
  let expiredAudit = 0;
  if (auditDays > 0) {
    const cutoff = new Date(Date.now() - auditDays * 86_400_000).toISOString();
    expiredAudit = await countRows(
      db,
      'SELECT COUNT(*) AS count FROM audit WHERE created_at < ?',
      cutoff,
    );
    if (expiredAudit > 0) {
      await db.prepare('DELETE FROM audit WHERE created_at < ?').bind(cutoff).run();
    }
  }

  const versionDays = nonNegativeInt(env.VERSION_RETENTION_DAYS, 0);
  const maxVersions = nonNegativeInt(env.VERSION_RETENTION_MAX_VERSIONS, 0);
  const expiredVersions = await pruneVersions(env, versionDays, maxVersions);

  const retriedWebhooks = await retryPendingWebhooks(env, 100);

  let orphanObjects = 0;
  let scannedObjects = 0;
  let orphanScanComplete = true;
  const graceSeconds = nonNegativeInt(env.ORPHAN_GRACE_SECONDS, 3600);
  const cutoffMs = Date.now() - graceSeconds * 1000;
  const maxObjects = nonNegativeInt(env.CLEANUP_MAX_OBJECTS, 10_000);
  let cursor = await loadCursor(db);
  let restarted = false;

  for (;;) {
    if (maxObjects > 0 && scannedObjects >= maxObjects) {
      orphanScanComplete = false;
      break;
    }
    const remaining = maxObjects > 0 ? maxObjects - scannedObjects : 1000;
    const pageLimit = Math.min(1000, Math.max(1, remaining));
    let listed: R2Objects;
    try {
      listed = await env.BUCKET.list({
        prefix: 'versions/v1/',
        limit: pageLimit,
        ...(cursor ? { cursor } : {}),
      });
    } catch (error) {
      if (cursor && !restarted) {
        console.error('cleanup cursor failed, restarting scan', error);
        cursor = null;
        restarted = true;
        await saveCursor(db, null);
        continue;
      }
      throw error;
    }
    const objects = listed.objects;
    scannedObjects += objects.length;
    const oldKeys = objects
      .filter((object) => object.uploaded.getTime() <= cutoffMs)
      .map((object) => object.key);
    if (oldKeys.length > 0) {
      const referenced = await referencedKeys(db, oldKeys);
      const orphans = oldKeys.filter((key) => !referenced.has(key));
      if (orphans.length > 0) {
        await env.BUCKET.delete(orphans);
        orphanObjects += orphans.length;
      }
    }
    if (!listed.truncated) {
      orphanScanComplete = true;
      break;
    }
    cursor = listed.cursor ?? null;
    if (!cursor) {
      orphanScanComplete = true;
      break;
    }
    if (maxObjects > 0 && scannedObjects >= maxObjects) {
      await saveCursor(db, cursor);
      orphanScanComplete = false;
      break;
    }
  }
  if (orphanScanComplete) {
    await saveCursor(db, null);
  }

  return {
    expiredLeases,
    expiredAudit,
    expiredVersions,
    retriedWebhooks,
    orphanObjects,
    scannedObjects,
    orphanScanComplete,
  };
}
