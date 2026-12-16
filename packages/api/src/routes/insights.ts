import { type Context, Hono } from 'hono';
import type { AppEnv } from '../env';
import { authenticate } from '../lib/auth';
import { forbidden, notFound } from '../lib/errors';
import { readDeployment } from '../lib/objects';
import {
  findStack,
  parseJson,
  type StackRow,
  toStackResponse,
  toStackSummary,
  toUpdateInfo,
  type UpdateRowDb,
} from '../store';

/**
 * Read-only endpoints for the operator console. They deliberately sit outside
 * the CLI's /api namespace so compatibility work never reshapes them.
 */
export const insights = new Hono<AppEnv>();

async function requireOrg(c: Context<AppEnv>, org: string) {
  const principal = await authenticate(c);
  if (org !== principal.org) {
    throw forbidden('this token is scoped to another organization');
  }
  return principal;
}

async function latestResourceSummary(
  c: Context<AppEnv>,
  stackId: string,
): Promise<{ resources: Array<{ urn: string; type: string; id: string }>; count: number }> {
  const latest = await c.env.DB.prepare(
    'SELECT key FROM stack_versions WHERE stack_id = ? ORDER BY version DESC LIMIT 1',
  )
    .bind(stackId)
    .first<{ key: string }>();
  if (!latest) {
    return { resources: [], count: 0 };
  }
  const stored = await readDeployment(c.env.BUCKET, latest.key);
  if (!stored) {
    return { resources: [], count: 0 };
  }
  const deployment = JSON.parse(new TextDecoder().decode(stored.bytes)) as {
    deployment?: { resources?: Array<{ urn?: string; type?: string; id?: string }> };
  };
  const resources = (deployment.deployment?.resources ?? []).slice(0, 200).map((resource) => ({
    urn: resource.urn ?? '',
    type: resource.type ?? '',
    id: resource.id ?? '',
  }));
  return { resources, count: deployment.deployment?.resources?.length ?? 0 };
}

insights.get('/api/v1/overview', async (c) => {
  const principal = await authenticate(c);
  const org = principal.org;

  const stacks = await c.env.DB.prepare(
    'SELECT COUNT(*) AS count FROM stacks WHERE org = ? AND deleted_at IS NULL',
  )
    .bind(org)
    .first<{ count: number }>();
  const updates = await c.env.DB.prepare(
    `SELECT COUNT(*) AS count,
            SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed
       FROM updates u JOIN stacks s ON s.id = u.stack_id
      WHERE s.org = ?`,
  )
    .bind(org)
    .first<{ count: number; failed: number | null }>();
  const active = await c.env.DB.prepare(
    `SELECT COUNT(*) AS count FROM update_leases l
       JOIN stacks s ON s.id = l.stack_id
      WHERE s.org = ? AND l.closed_at IS NULL AND l.expires_at > ?`,
  )
    .bind(org, new Date().toISOString())
    .first<{ count: number }>();

  return c.json({
    org,
    login: principal.login,
    stacks: stacks?.count ?? 0,
    updates: updates?.count ?? 0,
    failedUpdates: updates?.failed ?? 0,
    activeUpdates: active?.count ?? 0,
  });
});

insights.get('/api/v1/stacks', async (c) => {
  const principal = await authenticate(c);
  const { results } = await c.env.DB.prepare(
    'SELECT * FROM stacks WHERE org = ? AND deleted_at IS NULL ORDER BY project, stack',
  )
    .bind(principal.org)
    .all<StackRow>();

  const stacks = [];
  for (const row of results) {
    const summary = toStackSummary(row);
    const latest = await c.env.DB.prepare(
      `SELECT MAX(CAST(strftime('%s', started_at) AS INTEGER)) * 1000 AS last_update,
              MAX(resource_count) AS resource_count
         FROM updates WHERE stack_id = ? AND status = 'succeeded'`,
    )
      .bind(row.id)
      .first<{ last_update: number | null; resource_count: number | null }>();
    if (latest?.last_update) {
      summary.lastUpdate = latest.last_update;
    }
    if (latest?.resource_count) {
      summary.resourceCount = latest.resource_count;
    }
    const last = await c.env.DB.prepare(
      `SELECT status, kind, result, version FROM updates WHERE stack_id = ?
        ORDER BY created_at DESC LIMIT 1`,
    )
      .bind(row.id)
      .first<{ status: string; kind: string; result: string | null; version: number | null }>();
    const drift = row as StackRow & {
      drift_status: string | null;
      drift_checked_at: string | null;
      drift_summary: string | null;
    };
    stacks.push({
      ...summary,
      last,
      drift: drift.drift_status
        ? {
            status: drift.drift_status,
            checkedAt: drift.drift_checked_at,
            summary: drift.drift_summary,
          }
        : null,
    });
  }
  return c.json({ stacks });
});

insights.get('/api/v1/stacks/:org/:project/:stack', async (c) => {
  const org = c.req.param('org');
  await requireOrg(c, org);
  const row = await findStack(c.env.DB, org, c.req.param('project'), c.req.param('stack'));
  if (!row) {
    throw notFound('stack not found');
  }

  const { results: updates } = await c.env.DB.prepare(
    `SELECT id, stack_id, kind, status, version, started_at, finished_at, message, environment,
            actor, result, resource_count, resource_changes, checkpoint_key, checkpoint_seq,
            events_key, dry_run, created_at
       FROM updates WHERE stack_id = ? ORDER BY created_at DESC LIMIT 50`,
  )
    .bind(row.id)
    .all<UpdateRowDb>();

  return c.json({
    stack: toStackResponse(row),
    updates: updates.map((update) => ({ id: update.id, ...toUpdateInfo(update) })),
    latest: await latestResourceSummary(c, row.id),
  });
});

insights.get('/api/v1/updates/:id', async (c) => {
  const principal = await authenticate(c);
  const update = await c.env.DB.prepare(
    `SELECT u.*, s.org, s.project, s.stack, s.id AS stack_row_id
       FROM updates u JOIN stacks s ON s.id = u.stack_id
      WHERE u.id = ?`,
  )
    .bind(c.req.param('id'))
    .first<UpdateRowDb & { org: string; project: string; stack: string }>();
  if (!update || update.org !== principal.org) {
    throw notFound('update not found');
  }

  let events: unknown[] = [];
  if (update.events_key) {
    const listed = await c.env.BUCKET.list({ prefix: update.events_key, limit: 5 });
    const keys = listed.objects.map((object) => object.key).sort();
    for (const key of keys) {
      const object = await c.env.BUCKET.get(key);
      if (!object) {
        continue;
      }
      const batch = (await object.json()) as { events?: unknown[] };
      events = events.concat(batch.events ?? []);
      if (events.length >= 500) {
        break;
      }
    }
  }

  return c.json({
    update: toUpdateInfo(update),
    status: update.status,
    dryRun: update.dry_run === 1,
    actor: update.actor ?? '',
    stack: { org: update.org, project: update.project, stack: update.stack },
    events: events.slice(0, 500),
  });
});

insights.get('/api/v1/audit', async (c) => {
  const principal = await authenticate(c);
  const { results } = await c.env.DB.prepare(
    `SELECT id, actor, action, subject, detail, created_at FROM audit
      WHERE org = ? ORDER BY created_at DESC LIMIT 100`,
  )
    .bind(principal.org)
    .all<{
      id: string;
      actor: string;
      action: string;
      subject: string | null;
      detail: string | null;
      created_at: string;
    }>();

  return c.json({
    entries: results.map((row) => ({
      id: row.id,
      actor: row.actor,
      action: row.action,
      subject: row.subject ?? '',
      detail: parseJson<Record<string, unknown>>(row.detail, {}),
      createdAt: row.created_at,
    })),
  });
});

insights.get('/api/v1/tokens', async (c) => {
  const principal = await authenticate(c);
  if (principal.role !== 'admin') {
    throw forbidden('only admin tokens can list tokens');
  }
  const { results } = await c.env.DB.prepare(
    `SELECT id, name, login, role, created_at, last_used_at FROM tokens
      WHERE org = ? ORDER BY created_at DESC`,
  )
    .bind(principal.org)
    .all<{
      id: string;
      name: string;
      login: string;
      role: string;
      created_at: string;
      last_used_at: string | null;
    }>();

  return c.json({
    tokens: results.map((row) => ({
      id: row.id,
      name: row.name,
      login: row.login,
      role: row.role,
      createdAt: row.created_at,
      lastUsedAt: row.last_used_at,
    })),
  });
});
