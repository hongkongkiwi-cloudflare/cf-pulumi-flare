import { Hono } from 'hono';
import type { AppEnv } from '../env';
import { authenticate, requireWrite } from '../lib/auth';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors';
import { readJson } from '../lib/http';
import { newId, nowIso } from '../lib/ids';
import { isValidName } from '../lib/names';
import { putDeployment, versionKey } from '../lib/objects';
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

stacks.post('/api/stacks/:org/:project', async (c) => {
  const principal = await authenticate(c);
  requireWrite(principal);
  const org = c.req.param('org');
  const project = c.req.param('project');
  checkOrg(principal.org, org);
  if (!isValidName(project)) {
    throw badRequest('invalid project name');
  }

  const body = await readJson<CreateStackBody>(c).catch(() => ({}) as CreateStackBody);
  const stackName = body.stackName;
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
    await c.env.DB.prepare(
      `UPDATE stacks SET deleted_at = NULL, tags = ?, config = ?, updated_at = ? WHERE id = ?`,
    )
      .bind(tags, config, now, id)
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

  return c.json({});
});

// Older CLI shapes post the project in the body instead of the path.
stacks.post('/api/stacks/:org', async (c) => {
  const principal = await authenticate(c);
  requireWrite(principal);
  const org = c.req.param('org');
  checkOrg(principal.org, org);
  const body = await readJson<CreateStackBody>(c).catch(() => ({}) as CreateStackBody);
  if (!isValidName(body.projectName) || !isValidName(body.stackName)) {
    throw badRequest('invalid project or stack name');
  }

  const existing = await findStack(c.env.DB, org, body.projectName, body.stackName);
  if (existing) {
    throw conflict('stack already exists');
  }

  const now = nowIso();
  const id = newId();
  await c.env.DB.prepare(
    `INSERT INTO stacks (id, org, project, stack, tags, config, version, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`,
  )
    .bind(
      id,
      org,
      body.projectName,
      body.stackName,
      JSON.stringify(body.tags ?? {}),
      JSON.stringify(body.config ?? {}),
      now,
      now,
    )
    .run();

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
  await c.env.DB.prepare('UPDATE stacks SET deleted_at = ?, updated_at = ? WHERE id = ?')
    .bind(nowIso(), nowIso(), row.id)
    .run();
  await audit(c.env.DB, org, principal.login, 'stack.delete', `${org}/${project}/${stack}`, {});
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
  const target = await findStack(c.env.DB, org, newProject, newStack);
  if (target) {
    throw conflict('target stack already exists');
  }

  await c.env.DB.prepare('UPDATE stacks SET project = ?, stack = ?, updated_at = ? WHERE id = ?')
    .bind(newProject, newStack, nowIso(), row.id)
    .run();
  await audit(c.env.DB, org, principal.login, 'stack.rename', `${org}/${project}/${stack}`, {
    newProject,
    newStack,
  });
  return c.json({});
});
