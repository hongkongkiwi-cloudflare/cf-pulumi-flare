import { type Context, Hono } from 'hono';
import type { AppEnv } from '../env';
import { authenticate, authenticateUpdate, requireWrite, sha256Hex } from '../lib/auth';
import { badRequest, conflict, forbidden, notFound, unsupported } from '../lib/errors';
import { readJson, readRaw } from '../lib/http';
import { newId, nowIso, randomToken } from '../lib/ids';
import {
  deleteObject,
  emptyDeployment,
  eventsKey,
  eventsPrefix,
  putDeployment,
  putJson,
  readDeployment,
  stagingKey,
  versionKey,
} from '../lib/objects';
import { dispatchEvent } from '../lib/webhooks';
import {
  audit,
  findStack,
  isUpdateKind,
  type StackRow,
  toStackResponse,
  toUpdateInfo,
  type UpdateRowDb,
} from '../store';
import type {
  BeginUpdateRequest,
  BeginUpdateResponse,
  CompleteUpdateRequest,
  PatchCheckpointRequest,
  StartUpdateResponse,
  UntypedDeployment,
  UpdateStatus,
} from '../types';

export const updates = new Hono<AppEnv>();

const LEASE_MS = 30 * 60 * 1000;

const UPDATE_COLUMNS = `id, stack_id, kind, status, version, started_at, finished_at, message,
  environment, actor, result, resource_count, resource_changes, checkpoint_key, checkpoint_seq,
  events_key, dry_run, created_at`;

function checkOrg(principalOrg: string, org: string): void {
  if (org !== principalOrg) {
    throw forbidden('this token is scoped to another organization');
  }
}

function stackParams(c: Context<AppEnv>): { org: string; project: string; stack: string } {
  const org = c.req.param('org');
  const project = c.req.param('project');
  const stack = c.req.param('stack');
  if (!org || !project || !stack) {
    throw badRequest('invalid stack reference');
  }
  return { org, project, stack };
}

async function requireStack(
  c: Context<AppEnv>,
  ref: { org: string; project: string; stack: string },
) {
  const row = await findStack(c.env.DB, ref.org, ref.project, ref.stack);
  if (!row) {
    throw notFound(`stack '${ref.org}/${ref.project}/${ref.stack}' not found`);
  }
  return row;
}

async function closeExpiredLeases(db: D1Database, stackId: string): Promise<void> {
  const now = nowIso();
  await db
    .prepare(
      `UPDATE update_leases SET closed_at = ?
        WHERE stack_id = ? AND closed_at IS NULL AND expires_at <= ?`,
    )
    .bind(now, stackId, now)
    .run();
}

async function openLease(db: D1Database, stackId: string): Promise<boolean> {
  const row = await db
    .prepare('SELECT update_id FROM update_leases WHERE stack_id = ? AND closed_at IS NULL LIMIT 1')
    .bind(stackId)
    .first();
  return Boolean(row);
}

async function latestDeployment(
  c: Context<AppEnv>,
  row: StackRow,
): Promise<UntypedDeployment | undefined> {
  const latest = await c.env.DB.prepare(
    'SELECT version, key FROM stack_versions WHERE stack_id = ? ORDER BY version DESC LIMIT 1',
  )
    .bind(row.id)
    .first<{ version: number; key: string }>();
  if (!latest) {
    return undefined;
  }
  const stored = await readDeployment(c.env.BUCKET, latest.key);
  if (!stored) {
    return undefined;
  }
  return JSON.parse(new TextDecoder().decode(stored.bytes)) as UntypedDeployment;
}

async function findUpdate(
  c: Context<AppEnv>,
  stackId: string,
  _kind: string,
  updateId: string,
): Promise<UpdateRowDb> {
  const row = await c.env.DB.prepare(
    `SELECT ${UPDATE_COLUMNS} FROM updates WHERE id = ? AND stack_id = ?`,
  )
    .bind(updateId, stackId)
    .first<UpdateRowDb>();
  if (!row) {
    throw notFound('update not found');
  }
  return row;
}

function normalizeStatus(value: string | undefined): UpdateStatus {
  switch (value) {
    case 'succeeded':
    case 'failed':
    case 'cancelled':
    case 'awaiting':
    case 'running':
    case 'requested':
    case 'not started':
      return value;
    default:
      return 'failed';
  }
}

// --- Combined begin-update -------------------------------------------------

updates.post('/api/stacks/:org/:project/:stack/begin-update', async (c) => {
  const principal = await authenticate(c);
  requireWrite(principal);
  const ref = stackParams(c);
  checkOrg(principal.org, ref.org);
  const row = await requireStack(c, ref);
  const body = await readJson<BeginUpdateRequest>(c);

  const kind = body.updateKind;
  if (!kind || !isUpdateKind(kind) || kind === 'import') {
    throw badRequest('invalid update kind');
  }

  await closeExpiredLeases(c.env.DB, row.id);
  if (await openLease(c.env.DB, row.id)) {
    throw conflict('an update is already in progress for this stack');
  }

  // `pulumi up` previews through the update endpoints with dryRun set. Dry runs
  // do not persist a checkpoint and must not consume a stack version.
  const dryRun = body.program?.options?.dryRun === true;
  const version = dryRun ? row.version : row.version + 1;
  const updateId = newId();
  const token = randomToken(32);
  const tokenHash = await sha256Hex(token);
  const now = nowIso();
  const expiresAt = new Date(Date.now() + LEASE_MS).toISOString();
  const message = body.program?.metadata?.message ?? '';
  const environment = JSON.stringify(body.program?.metadata?.environment ?? {});

  try {
    await c.env.DB.batch([
      c.env.DB.prepare(
        `INSERT INTO updates (id, stack_id, kind, status, version, started_at, message, environment,
                              actor, dry_run, checkpoint_seq, created_at)
         VALUES (?, ?, ?, 'running', ?, ?, ?, ?, ?, ?, 0, ?)`,
      ).bind(
        updateId,
        row.id,
        kind,
        version,
        now,
        message,
        environment,
        principal.login,
        dryRun ? 1 : 0,
        now,
      ),
      c.env.DB.prepare(
        `INSERT INTO update_leases (update_id, stack_id, token_hash, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      ).bind(updateId, row.id, tokenHash, expiresAt, now),
    ]);
  } catch {
    throw conflict('an update is already in progress for this stack');
  }

  const tags = body.startUpdateRequest?.tags;
  if (tags) {
    await c.env.DB.prepare('UPDATE stacks SET tags = ?, updated_at = ? WHERE id = ?')
      .bind(JSON.stringify(tags), now, row.id)
      .run();
  }

  const deployment =
    (await latestDeployment(c, row)) ??
    emptyDeployment(new URL(c.req.url).origin, ref.org, ref.project, ref.stack);

  const response: BeginUpdateResponse = {
    updateID: updateId,
    version,
    token,
    tokenExpiration: Date.now() + LEASE_MS,
    deployment,
    stack: { ...toStackResponse(row), version },
  };
  return c.json(response);
});

// --- Import / export -------------------------------------------------------

updates.post('/api/stacks/:org/:project/:stack/import', async (c) => {
  const principal = await authenticate(c);
  requireWrite(principal);
  const ref = stackParams(c);
  checkOrg(principal.org, ref.org);
  const row = await requireStack(c, ref);
  const deployment = await readJson<UntypedDeployment>(c);
  if (!deployment.deployment) {
    throw badRequest('import payload has no deployment');
  }

  await closeExpiredLeases(c.env.DB, row.id);
  if (await openLease(c.env.DB, row.id)) {
    throw conflict('an update is in progress for this stack');
  }

  const version = row.version + 1;
  const key = versionKey(row.org, row.project, row.stack, version);
  const bytes = new TextEncoder().encode(JSON.stringify(deployment));
  const stored = await putDeployment(c.env.BUCKET, key, bytes);
  const now = nowIso();
  const updateId = newId();

  await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO stack_versions (id, stack_id, version, key, sha256, size, update_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(newId(), row.id, version, key, stored.sha256, stored.size, updateId, now),
    c.env.DB.prepare('UPDATE stacks SET version = ?, updated_at = ? WHERE id = ?').bind(
      version,
      now,
      row.id,
    ),
    c.env.DB.prepare(
      `INSERT INTO updates (id, stack_id, kind, status, version, started_at, finished_at,
                            actor, result, checkpoint_seq, created_at)
       VALUES (?, ?, 'import', 'succeeded', ?, ?, ?, ?, 'succeeded', 0, ?)`,
    ).bind(updateId, row.id, version, now, now, principal.login, now),
  ]);

  await audit(
    c.env.DB,
    row.org,
    principal.login,
    'stack.import',
    `${row.org}/${row.project}/${row.stack}`,
    {
      version,
    },
  );
  await dispatchEvent(c, {
    event: 'stack.import',
    org: row.org,
    project: row.project,
    stack: row.stack,
    actor: principal.login,
    tokenId: principal.tokenId,
    data: { updateId, version },
  });

  return c.json({ updateId });
});

updates.get('/api/stacks/:org/:project/:stack/export', async (c) => {
  const principal = await authenticate(c);
  const ref = stackParams(c);
  checkOrg(principal.org, ref.org);
  const row = await requireStack(c, ref);
  const deployment = await latestDeployment(c, row);
  if (!deployment) {
    throw notFound('stack has no updates');
  }
  return c.json(deployment);
});

updates.get('/api/stacks/:org/:project/:stack/export/:version', async (c) => {
  const principal = await authenticate(c);
  const ref = stackParams(c);
  checkOrg(principal.org, ref.org);
  const row = await requireStack(c, ref);
  const version = Number(c.req.param('version'));
  if (!Number.isInteger(version) || version <= 0) {
    throw badRequest('invalid version');
  }
  const record = await c.env.DB.prepare(
    'SELECT key FROM stack_versions WHERE stack_id = ? AND version = ?',
  )
    .bind(row.id, version)
    .first<{ key: string }>();
  if (!record) {
    throw notFound('version not found');
  }
  const stored = await readDeployment(c.env.BUCKET, record.key);
  if (!stored) {
    throw notFound('version not found');
  }
  return c.json(JSON.parse(new TextDecoder().decode(stored.bytes)));
});

// --- History ---------------------------------------------------------------

updates.get('/api/stacks/:org/:project/:stack/updates/latest', async (c) => {
  const principal = await authenticate(c);
  const ref = stackParams(c);
  checkOrg(principal.org, ref.org);
  const row = await requireStack(c, ref);
  const update = await c.env.DB.prepare(
    `SELECT ${UPDATE_COLUMNS} FROM updates WHERE stack_id = ? ORDER BY created_at DESC LIMIT 1`,
  )
    .bind(row.id)
    .first<UpdateRowDb>();
  if (!update) {
    throw notFound('stack has no updates');
  }
  return c.json(toUpdateInfo(update));
});

updates.get('/api/stacks/:org/:project/:stack/updates/:version', async (c) => {
  const principal = await authenticate(c);
  const ref = stackParams(c);
  checkOrg(principal.org, ref.org);
  const row = await requireStack(c, ref);
  const version = Number(c.req.param('version'));
  const update = await c.env.DB.prepare(
    `SELECT ${UPDATE_COLUMNS} FROM updates WHERE stack_id = ? AND version = ?`,
  )
    .bind(row.id, version)
    .first<UpdateRowDb>();
  if (!update) {
    throw notFound('update not found');
  }
  return c.json(toUpdateInfo(update));
});

updates.get('/api/stacks/:org/:project/:stack/updates', async (c) => {
  const principal = await authenticate(c);
  const ref = stackParams(c);
  checkOrg(principal.org, ref.org);
  const row = await requireStack(c, ref);

  const page = Math.max(1, Number(c.req.query('page') ?? '1') || 1);
  const pageSize = Math.min(100, Math.max(1, Number(c.req.query('pageSize') ?? '50') || 50));
  const { results } = await c.env.DB.prepare(
    `SELECT ${UPDATE_COLUMNS} FROM updates WHERE stack_id = ?
      ORDER BY created_at DESC LIMIT ? OFFSET ?`,
  )
    .bind(row.id, pageSize, (page - 1) * pageSize)
    .all<UpdateRowDb>();

  return c.json({ updates: results.map((update) => toUpdateInfo(update)) });
});

updates.get('/api/stacks/:org/:project/:stack/logs', async (c) => {
  const principal = await authenticate(c);
  const ref = stackParams(c);
  checkOrg(principal.org, ref.org);
  await requireStack(c, ref);
  return c.json({ logs: [] });
});

// --- Checkpoints -----------------------------------------------------------

async function storeCheckpoint(c: Context<AppEnv>, bytes: Uint8Array): Promise<void> {
  const ref = stackParams(c);
  const kind = c.req.param('kind') as string;
  const updateId = c.req.param('id') as string;
  const row = await requireStack(c, ref);
  const update = await findUpdate(c, row.id, kind, updateId);
  const key = stagingKey(update.id);
  await putDeployment(c.env.BUCKET, key, bytes);
  await c.env.DB.prepare(
    'UPDATE updates SET checkpoint_key = ?, checkpoint_seq = checkpoint_seq + 1, status = ? WHERE id = ?',
  )
    .bind(key, update.status === 'requested' ? 'running' : update.status, update.id)
    .run();
}

updates.patch('/api/stacks/:org/:project/:stack/:kind/:id/checkpoint', async (c) => {
  await authenticateUpdate(c, c.req.param('kind') as string, c.req.param('id') as string);
  const body = await readJson<PatchCheckpointRequest>(c);
  if (body.deployment === undefined || body.deployment === null) {
    throw badRequest('checkpoint has no deployment');
  }
  await storeCheckpoint(c, new TextEncoder().encode(JSON.stringify(body)));
  return c.json({});
});

updates.patch('/api/stacks/:org/:project/:stack/:kind/:id/checkpointverbatim', async (c) => {
  await authenticateUpdate(c, c.req.param('kind') as string, c.req.param('id') as string);
  const { text, bytes } = await readRaw(c);
  try {
    JSON.parse(text);
  } catch {
    throw badRequest('checkpoint is not valid JSON');
  }
  await storeCheckpoint(c, bytes);
  return c.json({});
});

updates.patch('/api/stacks/:org/:project/:stack/:kind/:id/checkpointdelta', async () => {
  throw unsupported('delta checkpoints are not supported by this backend');
});

// --- Events, leases, completion -------------------------------------------

async function storeEvents(c: Context<AppEnv>, update: UpdateRowDb, body: unknown): Promise<void> {
  const stack = await c.env.DB.prepare('SELECT * FROM stacks WHERE id = ?')
    .bind(update.stack_id)
    .first<StackRow>();
  if (!stack) {
    throw notFound('stack not found');
  }
  const suffix = `${Date.now()}-${newId()}`;
  const key = eventsKey(stack.org, stack.project, stack.stack, update.id, suffix);
  await putJson(c.env.BUCKET, key, body);
  if (!update.events_key) {
    const prefix = eventsPrefix(stack.org, stack.project, stack.stack, update.id);
    await c.env.DB.prepare('UPDATE updates SET events_key = ? WHERE id = ?')
      .bind(prefix, update.id)
      .run();
  }
}

updates.post('/api/stacks/:org/:project/:stack/:kind/:id/events/batch', async (c) => {
  const update = await authenticateUpdate(
    c,
    c.req.param('kind') as string,
    c.req.param('id') as string,
  );
  await storeEvents(c, update, await readJson<unknown>(c));
  return c.json({});
});

updates.post('/api/stacks/:org/:project/:stack/:kind/:id/events', async (c) => {
  const update = await authenticateUpdate(
    c,
    c.req.param('kind') as string,
    c.req.param('id') as string,
  );
  await storeEvents(c, update, await readJson<unknown>(c));
  return c.json({});
});

updates.post('/api/stacks/:org/:project/:stack/:kind/:id/renew_lease', async (c) => {
  await authenticateUpdate(c, c.req.param('kind') as string, c.req.param('id') as string);
  const updateId = c.req.param('id') as string;
  const body = await readJson<{ token?: string; duration?: number }>(c).catch(
    () => ({}) as { token?: string; duration?: number },
  );
  const headerToken = /^\s*update-token\s+(\S+)\s*$/i.exec(
    c.req.header('authorization') ?? '',
  )?.[1];
  const requested = Math.max(60, Math.min(body.duration ?? LEASE_MS / 1000, 24 * 60 * 60));
  const expiresAt = new Date(Date.now() + requested * 1000).toISOString();
  await c.env.DB.prepare('UPDATE update_leases SET expires_at = ? WHERE update_id = ?')
    .bind(expiresAt, updateId)
    .run();
  return c.json({
    token: headerToken ?? body.token ?? '',
    tokenExpiration: Date.parse(expiresAt),
  });
});

updates.post('/api/stacks/:org/:project/:stack/:kind/:id/complete', async (c) => {
  const kind = c.req.param('kind') as string;
  const updateId = c.req.param('id') as string;
  const update = await authenticateUpdate(c, kind, updateId);
  const body = await readJson<CompleteUpdateRequest>(c).catch(
    () => ({ status: 'failed' }) as CompleteUpdateRequest,
  );
  const status = normalizeStatus(body.status);
  const succeeded = status === 'succeeded' || status === 'awaiting';
  const mustPersist = succeeded && update.kind !== 'preview' && update.dry_run === 0;

  const stack = await c.env.DB.prepare('SELECT * FROM stacks WHERE id = ?')
    .bind(update.stack_id)
    .first<StackRow>();
  if (!stack) {
    throw notFound('stack not found');
  }

  const now = nowIso();
  const result = succeeded ? (status === 'awaiting' ? 'awaiting' : 'succeeded') : 'failed';
  const version = update.version ?? stack.version;

  if (mustPersist) {
    const staging = stagingKey(update.id);
    const stored = await readDeployment(c.env.BUCKET, staging);
    if (!stored) {
      throw badRequest('no checkpoint was uploaded for this update');
    }
    const key = versionKey(stack.org, stack.project, stack.stack, version);
    await putDeployment(c.env.BUCKET, key, stored.bytes);
    const parsed = JSON.parse(new TextDecoder().decode(stored.bytes)) as {
      deployment?: { resources?: unknown[] };
    };
    const resourceCount = Array.isArray(parsed.deployment?.resources)
      ? parsed.deployment.resources.length
      : 0;

    await c.env.DB.batch([
      c.env.DB.prepare(
        `INSERT OR IGNORE INTO stack_versions (id, stack_id, version, key, sha256, size, update_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(newId(), stack.id, version, key, stored.sha256, stored.size, update.id, now),
      c.env.DB.prepare(
        'UPDATE stacks SET version = MAX(version, ?), updated_at = ? WHERE id = ?',
      ).bind(version, now, stack.id),
      c.env.DB.prepare(
        `UPDATE updates SET status = ?, result = ?, finished_at = ?, resource_count = ?
          WHERE id = ?`,
      ).bind(status, result, now, resourceCount, update.id),
      c.env.DB.prepare('UPDATE update_leases SET closed_at = ? WHERE update_id = ?').bind(
        now,
        update.id,
      ),
    ]);
    try {
      await deleteObject(c.env.BUCKET, staging);
    } catch (error) {
      console.warn('failed to delete checkpoint staging object', error);
    }
  } else {
    await c.env.DB.batch([
      c.env.DB.prepare(
        'UPDATE updates SET status = ?, result = ?, finished_at = ? WHERE id = ?',
      ).bind(status, result, now, update.id),
      c.env.DB.prepare('UPDATE update_leases SET closed_at = ? WHERE update_id = ?').bind(
        now,
        update.id,
      ),
    ]);
  }

  await audit(c.env.DB, stack.org, update.actor ?? 'unknown', 'update.complete', update.id, {
    kind: update.kind,
    status,
    version,
  });
  await dispatchEvent(c, {
    event: 'update.complete',
    org: stack.org,
    project: stack.project,
    stack: stack.stack,
    actor: update.actor ?? 'unknown',
    data: { updateId: update.id, kind: update.kind, status, result, version },
  });

  return c.json({});
});

// --- Legacy create/start/status --------------------------------------------

updates.get('/api/stacks/:org/:project/:stack/:kind/:id', async (c) => {
  const principal = await authenticate(c);
  const ref = stackParams(c);
  checkOrg(principal.org, ref.org);
  const row = await requireStack(c, ref);
  const update = await findUpdate(
    c,
    row.id,
    c.req.param('kind') as string,
    c.req.param('id') as string,
  );
  // The CLI polls this endpoint for update results while waiting on an import.
  // A null continuation token signals that the update is finished.
  return c.json({
    status: update.status,
    events: [],
    continuationToken: null,
  });
});

updates.post('/api/stacks/:org/:project/:stack/:kind', async (c) => {
  const principal = await authenticate(c);
  requireWrite(principal);
  const ref = stackParams(c);
  checkOrg(principal.org, ref.org);
  const kind = c.req.param('kind') as string;
  if (!isUpdateKind(kind) || kind === 'import') {
    throw notFound('unknown update endpoint');
  }
  const row = await requireStack(c, ref);
  const body = await readJson<BeginUpdateRequest>(c).catch(() => ({}) as BeginUpdateRequest);
  const now = nowIso();
  const updateId = newId();
  await c.env.DB.prepare(
    `INSERT INTO updates (id, stack_id, kind, status, message, environment, actor, dry_run,
                          checkpoint_seq, created_at)
     VALUES (?, ?, ?, 'requested', ?, ?, ?, ?, 0, ?)`,
  )
    .bind(
      updateId,
      row.id,
      kind,
      body.program?.metadata?.message ?? '',
      JSON.stringify(body.program?.metadata?.environment ?? {}),
      principal.login,
      body.program?.options?.dryRun === true ? 1 : 0,
      now,
    )
    .run();
  return c.json({ updateID: updateId });
});

updates.post('/api/stacks/:org/:project/:stack/:kind/:id', async (c) => {
  const principal = await authenticate(c);
  requireWrite(principal);
  const ref = stackParams(c);
  checkOrg(principal.org, ref.org);
  const kind = c.req.param('kind') as string;
  const updateId = c.req.param('id') as string;
  const row = await requireStack(c, ref);
  const update = await findUpdate(c, row.id, kind, updateId);
  if (update.status !== 'requested' && update.status !== 'not started') {
    throw conflict('update has already started');
  }

  await closeExpiredLeases(c.env.DB, row.id);
  if (await openLease(c.env.DB, row.id)) {
    throw conflict('an update is already in progress for this stack');
  }

  const version = update.dry_run === 1 ? row.version : row.version + 1;
  const token = randomToken(32);
  const tokenHash = await sha256Hex(token);
  const now = nowIso();
  const expiresAt = new Date(Date.now() + LEASE_MS).toISOString();

  try {
    await c.env.DB.batch([
      c.env.DB.prepare(
        `UPDATE updates SET status = 'running', version = ?, started_at = ? WHERE id = ?`,
      ).bind(version, now, updateId),
      c.env.DB.prepare(
        `INSERT INTO update_leases (update_id, stack_id, token_hash, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      ).bind(updateId, row.id, tokenHash, expiresAt, now),
    ]);
  } catch {
    throw conflict('an update is already in progress for this stack');
  }

  const response: StartUpdateResponse = {
    version,
    token,
    tokenExpiration: Date.now() + LEASE_MS,
  };
  return c.json(response);
});
