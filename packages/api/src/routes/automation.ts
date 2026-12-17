import { type Context, Hono } from 'hono';
import type { AppEnv, Env } from '../env';
import { authenticate, requireWrite } from '../lib/auth';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors';
import {
  type DispatchTarget,
  dispatchWorkflow,
  isDeployCommand,
  normalizeRepo,
  normalizeWorkflow,
} from '../lib/github';
import { readJson } from '../lib/http';
import { newId, nowIso } from '../lib/ids';
import { dispatchEvent } from '../lib/webhooks';
import { audit, findStack, type StackRow } from '../store';

export const automation = new Hono<AppEnv>();

export interface AutomationRow extends StackRow {
  deploy_repo: string | null;
  deploy_workflow: string | null;
  drift_enabled: number;
  drift_status: string | null;
  drift_checked_at: string | null;
  drift_summary: string | null;
}

function targetFor(stack: AutomationRow | null, env: Env): DispatchTarget | null {
  const repo = stack?.deploy_repo ?? env.GITHUB_REPO ?? null;
  if (!repo) {
    return null;
  }
  return {
    repo,
    workflow: stack?.deploy_workflow ?? env.GITHUB_WORKFLOW ?? 'pulumi.yml',
    ref: env.GITHUB_REF ?? 'main',
  };
}

function serializeAutomation(stack: AutomationRow, env: Env) {
  const target = targetFor(stack, env);
  return {
    repo: stack.deploy_repo,
    workflow: stack.deploy_workflow,
    driftEnabled: stack.drift_enabled === 1,
    driftStatus: stack.drift_status,
    driftCheckedAt: stack.drift_checked_at,
    driftSummary: stack.drift_summary,
    effective: target,
    dispatchAvailable: Boolean(env.GITHUB_TOKEN && target),
  };
}

async function loadAutomation(
  c: Context<AppEnv>,
): Promise<{ principal: Awaited<ReturnType<typeof authenticate>>; row: AutomationRow }> {
  const principal = await authenticate(c);
  const org = c.req.param('org') as string;
  if (org !== principal.org) {
    throw forbidden('this token is scoped to another organization');
  }
  const row = await c.env.DB.prepare(
    'SELECT * FROM stacks WHERE org = ? AND project = ? AND stack = ? AND deleted_at IS NULL',
  )
    .bind(org, c.req.param('project'), c.req.param('stack'))
    .first<AutomationRow>();
  if (!row) {
    throw notFound('stack not found');
  }
  return { principal, row };
}

async function recordDispatch(
  env: Env,
  row: AutomationRow,
  target: DispatchTarget,
  command: string,
  status: 'dispatched' | 'failed',
  actor: string,
  detail: string | null,
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO dispatches (id, stack_id, command, repo, workflow, ref, status, requested_by, detail, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      newId(),
      row.id,
      command,
      target.repo,
      target.workflow,
      target.ref,
      status,
      actor,
      detail,
      nowIso(),
    )
    .run();
}

automation.get('/api/v1/stacks/:org/:project/:stack/automation', async (c) => {
  const { row } = await loadAutomation(c);
  const { results } = await c.env.DB.prepare(
    `SELECT id, command, repo, workflow, ref, status, requested_by, detail, created_at
       FROM dispatches WHERE stack_id = ? ORDER BY created_at DESC LIMIT 10`,
  )
    .bind(row.id)
    .all();
  return c.json({ automation: serializeAutomation(row, c.env), dispatches: results });
});

automation.patch('/api/v1/stacks/:org/:project/:stack/automation', async (c) => {
  const { principal, row } = await loadAutomation(c);
  requireWrite(principal);

  const body = await readJson<{
    repo?: string | null;
    workflow?: string | null;
    driftEnabled?: boolean;
  }>(c);
  const repo = body.repo === undefined ? row.deploy_repo : normalizeRepo(body.repo);
  if (body.repo !== undefined && body.repo !== null && !repo) {
    throw badRequest('repo must be owner/name');
  }
  const workflow =
    body.workflow === undefined ? row.deploy_workflow : normalizeWorkflow(body.workflow);
  if (body.workflow !== undefined && body.workflow !== null && !workflow) {
    throw badRequest('workflow must be a .yml or .yaml file name');
  }
  const driftEnabled =
    body.driftEnabled === undefined ? row.drift_enabled === 1 : body.driftEnabled;

  await c.env.DB.prepare(
    `UPDATE stacks SET deploy_repo = ?, deploy_workflow = ?, drift_enabled = ?, updated_at = ?
      WHERE id = ?`,
  )
    .bind(repo, workflow, driftEnabled ? 1 : 0, nowIso(), row.id)
    .run();
  await audit(
    c.env.DB,
    row.org,
    principal.login,
    'automation.update',
    `${row.org}/${row.project}/${row.stack}`,
    {
      repo,
      workflow,
      driftEnabled,
    },
  );

  const updated: AutomationRow = {
    ...row,
    deploy_repo: repo,
    deploy_workflow: workflow,
    drift_enabled: driftEnabled ? 1 : 0,
  };
  return c.json({ automation: serializeAutomation(updated, c.env) });
});

automation.post('/api/v1/stacks/:org/:project/:stack/dispatch', async (c) => {
  const { principal, row } = await loadAutomation(c);
  requireWrite(principal);

  const body = await readJson<{ command?: string }>(c);
  if (!isDeployCommand(body.command)) {
    throw badRequest('command must be one of update, preview, refresh, destroy');
  }
  const target = targetFor(row, c.env);
  if (!target) {
    throw badRequest('no GitHub repository is configured for this stack');
  }
  if (!c.env.GITHUB_TOKEN) {
    throw badRequest('GITHUB_TOKEN is not configured on this deployment');
  }

  const open = await c.env.DB.prepare(
    'SELECT update_id FROM update_leases WHERE stack_id = ? AND closed_at IS NULL AND expires_at > ?',
  )
    .bind(row.id, nowIso())
    .first();
  if (open) {
    throw conflict('an update is already running; wait for it to finish');
  }

  try {
    await dispatchWorkflow(
      c.env.GITHUB_TOKEN,
      target,
      {
        org: row.org,
        project: row.project,
        stack: row.stack,
        command: body.command,
      },
      { apiBase: c.env.GITHUB_API_URL },
    );
  } catch (error) {
    await recordDispatch(
      c.env,
      row,
      target,
      body.command,
      'failed',
      principal.login,
      String(error).slice(0, 500),
    );
    throw badRequest(String(error));
  }

  await recordDispatch(c.env, row, target, body.command, 'dispatched', principal.login, null);
  await audit(
    c.env.DB,
    row.org,
    principal.login,
    'dispatch',
    `${row.org}/${row.project}/${row.stack}`,
    {
      command: body.command,
      repo: target.repo,
      workflow: target.workflow,
    },
  );
  await dispatchEvent(c, {
    event: 'dispatch',
    org: row.org,
    project: row.project,
    stack: row.stack,
    actor: principal.login,
    tokenId: principal.tokenId,
    data: { command: body.command, repo: target.repo, workflow: target.workflow },
  });

  return c.json({ dispatched: true, command: body.command, target });
});

automation.post('/api/v1/stacks/:org/:project/:stack/drift', async (c) => {
  const principal = await authenticate(c);
  requireWrite(principal);
  const org = c.req.param('org') as string;
  if (org !== principal.org) {
    throw forbidden('this token is scoped to another organization');
  }
  const row = await findStack(
    c.env.DB,
    org,
    c.req.param('project') as string,
    c.req.param('stack') as string,
  );
  if (!row) {
    throw notFound('stack not found');
  }

  const body = await readJson<{ status?: string; summary?: string }>(c);
  if (body.status !== 'clean' && body.status !== 'drift') {
    throw badRequest('status must be clean or drift');
  }
  const summary = (body.summary ?? '').slice(0, 2000);
  const now = nowIso();

  await c.env.DB.prepare(
    'UPDATE stacks SET drift_status = ?, drift_checked_at = ?, drift_summary = ?, updated_at = ? WHERE id = ?',
  )
    .bind(body.status, now, summary, now, row.id)
    .run();
  await audit(
    c.env.DB,
    org,
    principal.login,
    'drift.report',
    `${org}/${row.project}/${row.stack}`,
    {
      status: body.status,
      summary,
    },
  );
  await dispatchEvent(c, {
    event: 'drift.report',
    org,
    project: row.project,
    stack: row.stack,
    actor: principal.login,
    tokenId: principal.tokenId,
    data: { status: body.status, summary },
  });

  return c.json({ recorded: true });
});

automation.post('/api/v1/drift/scan', async (c) => {
  const principal = await authenticate(c);
  requireWrite(principal);
  return c.json(await scanForDrift(c.env, principal.login));
});

export async function scanForDrift(
  env: Env,
  actor: string,
): Promise<{ dispatched: number; skipped: number; reason?: string; stacks: string[] }> {
  if (!env.GITHUB_TOKEN) {
    return { dispatched: 0, skipped: 0, reason: 'GITHUB_TOKEN is not configured', stacks: [] };
  }
  if (!env.GITHUB_REPO) {
    return { dispatched: 0, skipped: 0, reason: 'GITHUB_REPO is not configured', stacks: [] };
  }

  const { results } = await env.DB.prepare(
    `SELECT s.* FROM stacks s
      WHERE s.drift_enabled = 1 AND s.deleted_at IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM update_leases l
           WHERE l.stack_id = s.id AND l.closed_at IS NULL AND l.expires_at > ?
        )
      ORDER BY COALESCE(s.drift_checked_at, '1970-01-01') ASC
      LIMIT 20`,
  )
    .bind(nowIso())
    .all<AutomationRow>();

  const dispatched: string[] = [];
  let skipped = 0;
  for (const row of results) {
    const target = targetFor(row, env);
    if (!target) {
      skipped += 1;
      continue;
    }
    const recent = await env.DB.prepare(
      `SELECT id FROM dispatches
        WHERE stack_id = ? AND detail = 'drift' AND created_at > ? LIMIT 1`,
    )
      .bind(row.id, new Date(Date.now() - 10 * 60 * 1000).toISOString())
      .first();
    if (recent) {
      skipped += 1;
      continue;
    }

    try {
      await dispatchWorkflow(
        env.GITHUB_TOKEN,
        target,
        {
          org: row.org,
          project: row.project,
          stack: row.stack,
          command: 'preview',
        },
        { apiBase: env.GITHUB_API_URL },
      );
      await recordDispatch(env, row, target, 'preview', 'dispatched', actor, 'drift');
      await env.DB.prepare('UPDATE stacks SET drift_checked_at = ? WHERE id = ?')
        .bind(nowIso(), row.id)
        .run();
      dispatched.push(`${row.project}/${row.stack}`);
    } catch (error) {
      skipped += 1;
      await recordDispatch(
        env,
        row,
        target,
        'preview',
        'failed',
        actor,
        String(error).slice(0, 500),
      );
    }
  }

  return { dispatched: dispatched.length, skipped, stacks: dispatched };
}
