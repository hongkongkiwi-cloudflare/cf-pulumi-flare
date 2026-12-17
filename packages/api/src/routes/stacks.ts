import type { Context } from 'hono';
import { Hono } from 'hono';
import type { AppEnv } from '../env';
import { authenticate, requireWrite } from '../lib/auth';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors';
import { readJson } from '../lib/http';
import { newId, nowIso } from '../lib/ids';
import { isValidName } from '../lib/names';
import { putDeployment, versionKey } from '../lib/objects';
import { dispatchEvent } from '../lib/webhooks';
import {
  audit,
  findStack,
  parseJson,
  type StackRow,
  toStackResponse,
  toStackSummary,
} from '../store';
import type { StackConfig, UntypedDeployment } from '../types';

export const stacks = new Hono<AppEnv>();

interface CreateStackBody {
  stackName?: string;
  projectName?: string;
  tags?: Record<string, string>;
  state?: UntypedDeployment;
  config?: StackConfig;
}

type StackPrincipal = Awaited<ReturnType<typeof authenticate>>;

function checkOrg(principalOrg: string, org: string): void {
  if (org !== principalOrg) {
    throw forbidden('this token is scoped to another organization');
  }
}

async function storeInitialState(
  env: AppEnv['Bindings'],
  row: StackRow,
  state: UntypedDeployment,
): Promise<void> {
  if (!state.deployment) {
    return;
  }
  const bytes = new TextEncoder().encode(JSON.stringify(state));
  const key = versionKey(row.org, row.project, row.stack, 1);
  const stored = await putDeployment(env.BUCKET, key, bytes);
  await env.DB.batch([
    env.DB.prepare(
      `INSERT OR IGNORE INTO stack_versions (id, stack_id, version, key, sha256, size, update_id, created_at)
       VALUES (?, ?, 1, ?, ?, ?, NULL, ?)`,
    ).bind(newId(), row.id, key, stored.sha256, stored.size, nowIso()),
    env.DB.prepare('UPDATE stacks SET version = 1, updated_at = ? WHERE id = ?').bind(
      nowIso(),
      row.id,
    ),
  ]);
}

async function purgeStackData(c: Context<AppEnv>, stackId: string): Promise<void> {
  const { results } = await c.env.DB.prepare('SELECT key FROM stack_versions WHERE stack_id = ?')
    .bind(stackId)
    .all<{ key: string }>();
  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM dispatches WHERE stack_id = ?').bind(stackId),
    c.env.DB.prepare('DELETE FROM update_leases WHERE stack_id = ?').bind(stackId),
    c.env.DB.prepare('DELETE FROM stack_versions WHERE stack_id = ?').bind(stackId),
    c.env.DB.prepare('DELETE FROM updates WHERE stack_id = ?').bind(stackId),
    c.env.DB.prepare('DELETE FROM stack_keys WHERE stack_id = ?').bind(stackId),
  ]);
  if (results.length > 0) {
    try {
      await c.env.BUCKET.delete(results.map((row) => row.key));
    } catch (error) {
      console.error('failed to remove old stack versions from R2', error);
    }
  }
}

async function createStack(
  c: Context<AppEnv>,
  principal: StackPrincipal,
  org: string,
  project: string,
  stackName: string,
  body: CreateStackBody,
): Promise<StackRow> {
  checkOrg(principal.org, org);
  if (!isValidName(project)) {
    throw badRequest('invalid project name');
  }
  if (!isValidName(stackName)) {
    throw badRequest('invalid stack name');
  }

  const existing = await findStack(c.env.DB, org, project, stackName, true);
  if (existing && !existing.deleted_at) {
    throw conflict(`stack '${org}/${project}/${stackName}' already exists`);
  }

  const now = nowIso();
  const id = existing?.id ?? newId();
  const tags = JSON.stringify(body.tags ?? {});
  const config = JSON.stringify(body.config ?? {});

  if (existing) {
    await purgeStackData(c, id);
    await c.env.DB.prepare(
      `UPDATE stacks
          SET deleted_at = NULL, tags = ?, config = ?, version = 0, created_at = ?, updated_at = ?,
              deploy_repo = NULL, deploy_workflow = NULL, drift_enabled = 0, drift_status = NULL,
              drift_checked_at = NULL, drift_summary = NULL
        WHERE id = ?`,
    )
      .bind(tags, config, now, now, id)
      .run();
  } else {
    await c.env.DB.prepare(
      `INSERT INTO stacks (id, org, project, stack, tags, config, version, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`,
    )
      .bind(id, org, project, stackName, tags, config, now, now)
      .run();
  }

  const row = await findStack(c.env.DB, org, project, stackName);
  if (!row) {
    throw notFound('stack was not created');
  }
  if (body.state) {
    await storeInitialState(c.env, row, body.state);
  }

  await audit(c.env.DB, org, principal.login, 'stack.create', `${org}/${project}/${stackName}`, {
    token: principal.tokenId,
  });
  await dispatchEvent(c, {
    event: 'stack.create',
    org,
    project,
    stack: stackName,
    actor: principal.login,
    tokenId: principal.tokenId,
    data: { version: body.state?.deployment ? 1 : 0 },
  });
  return row;
}

stacks.post('/api/stacks/:org/:project', async (c) => {
  const principal = await authenticate(c);
  requireWrite(principal);
  const body = await readJson<CreateStackBody>(c).catch(() => ({}) as CreateStackBody);
  await createStack(
    c,
    principal,
    c.req.param('org'),
    c.req.param('project'),
    body.stackName ?? '',
    body,
  );
  return c.json({});
});

// Older CLI shapes post the project in the body instead of the path.
stacks.post('/api/stacks/:org', async (c) => {
  const principal = await authenticate(c);
  requireWrite(principal);
  const body = await readJson<CreateStackBody>(c).catch(() => ({}) as CreateStackBody);
  await createStack(
    c,
    principal,
    c.req.param('org'),
    body.projectName ?? '',
    body.stackName ?? '',
    body,
  );
  return c.json({});
});

stacks.get('/api/stacks/:org', async (c) => {
  const principal = await authenticate(c);
  const org = c.req.param('org');
  checkOrg(principal.org, org);

  const { results } = await c.env.DB.prepare(
    'SELECT * FROM stacks WHERE org = ? AND deleted_at IS NULL ORDER BY project, stack',
  )
    .bind(org)
    .all<StackRow>();

  return c.json({ stacks: results.map((row) => toStackSummary(row)) });
});

stacks.on('HEAD', '/api/stacks/:org/:project', async (c) => {
  const principal = await authenticate(c);
  const org = c.req.param('org');
  const project = c.req.param('project');
  checkOrg(principal.org, org);
  const row = await c.env.DB.prepare(
    'SELECT id FROM stacks WHERE org = ? AND project = ? AND deleted_at IS NULL LIMIT 1',
  )
    .bind(org, project)
    .first();
  if (!row) {
    return c.body(null, 404);
  }
  return c.body(null, 200);
});

stacks.get('/api/stacks/:org/:project/:stack', async (c) => {
  const principal = await authenticate(c);
  const { org, project, stack } = c.req.param() as { org: string; project: string; stack: string };
  checkOrg(principal.org, org);
  const row = await findStack(c.env.DB, org, project, stack);
  if (!row) {
    throw notFound('stack not found');
  }
  return c.json(toStackResponse(row));
});

stacks.delete('/api/stacks/:org/:project/:stack', async (c) => {
  const principal = await authenticate(c);
  requireWrite(principal);
  const { org, project, stack } = c.req.param() as { org: string; project: string; stack: string };
  checkOrg(principal.org, org);
  const row = await findStack(c.env.DB, org, project, stack);
  if (!row) {
    throw notFound('stack not found');
  }
  const now = nowIso();
  await c.env.DB.prepare(
    `UPDATE update_leases SET closed_at = ?
      WHERE stack_id = ? AND closed_at IS NULL AND expires_at <= ?`,
  )
    .bind(now, row.id, now)
    .run();
  const open = await c.env.DB.prepare(
    'SELECT update_id FROM update_leases WHERE stack_id = ? AND closed_at IS NULL LIMIT 1',
  )
    .bind(row.id)
    .first();
  if (open) {
    throw conflict('an update is in progress for this stack');
  }
  await c.env.DB.prepare('UPDATE stacks SET deleted_at = ?, updated_at = ? WHERE id = ?')
    .bind(now, now, row.id)
    .run();
  await audit(c.env.DB, org, principal.login, 'stack.delete', `${org}/${project}/${stack}`, {});
  await dispatchEvent(c, {
    event: 'stack.delete',
    org,
    project,
    stack,
    actor: principal.login,
    tokenId: principal.tokenId,
    data: {},
  });
  return c.json({});
});

stacks.patch('/api/stacks/:org/:project/:stack/tags', async (c) => {
  const principal = await authenticate(c);
  requireWrite(principal);
  const { org, project, stack } = c.req.param() as { org: string; project: string; stack: string };
  checkOrg(principal.org, org);
  const row = await findStack(c.env.DB, org, project, stack);
  if (!row) {
    throw notFound('stack not found');
  }
  const body = await readJson<Record<string, string>>(c).catch(() => ({}));
  await c.env.DB.prepare('UPDATE stacks SET tags = ?, updated_at = ? WHERE id = ?')
    .bind(JSON.stringify(body), nowIso(), row.id)
    .run();
  return c.json({});
});

stacks.put('/api/stacks/:org/:project/:stack/config', async (c) => {
  const principal = await authenticate(c);
  requireWrite(principal);
  const { org, project, stack } = c.req.param() as { org: string; project: string; stack: string };
  checkOrg(principal.org, org);
  const row = await findStack(c.env.DB, org, project, stack);
  if (!row) {
    throw notFound('stack not found');
  }
  const body = await readJson<StackConfig>(c).catch(() => ({}) as StackConfig);
  const merged: StackConfig = { ...parseJson<StackConfig>(row.config, {}), ...body };
  await c.env.DB.prepare('UPDATE stacks SET config = ?, updated_at = ? WHERE id = ?')
    .bind(JSON.stringify(merged), nowIso(), row.id)
    .run();
  return c.json({});
});

stacks.post('/api/stacks/:org/:project/:stack/rename', async (c) => {
  const principal = await authenticate(c);
  requireWrite(principal);
  const { org, project, stack } = c.req.param() as { org: string; project: string; stack: string };
  checkOrg(principal.org, org);
  const row = await findStack(c.env.DB, org, project, stack);
  if (!row) {
    throw notFound('stack not found');
  }

  const body = await readJson<{ newName?: string; newProject?: string }>(c).catch(
    (): { newName?: string; newProject?: string } => ({}),
  );
  const newStack = body.newName ?? stack;
  const newProject = body.newProject ?? project;
  if (!isValidName(newStack) || !isValidName(newProject)) {
    throw badRequest('invalid new stack name');
  }
  const target = await findStack(c.env.DB, org, newProject, newStack, true);
  if (target && target.id !== row.id) {
    throw conflict('target stack already exists');
  }

  await c.env.DB.prepare('UPDATE stacks SET project = ?, stack = ?, updated_at = ? WHERE id = ?')
    .bind(newProject, newStack, nowIso(), row.id)
    .run();
  await audit(c.env.DB, org, principal.login, 'stack.rename', `${org}/${project}/${stack}`, {
    newProject,
    newStack,
  });
  await dispatchEvent(c, {
    event: 'stack.rename',
    org,
    project: newProject,
    stack: newStack,
    actor: principal.login,
    tokenId: principal.tokenId,
    data: { oldProject: project, oldStack: stack, newProject, newStack },
  });
  return c.json({});
});
