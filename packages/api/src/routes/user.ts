import { Hono } from 'hono';
import type { AppEnv } from '../env';
import { authenticate } from '../lib/auth';
import { forbidden } from '../lib/errors';
import { type StackRow, toStackSummary } from '../store';

export const user = new Hono<AppEnv>();

user.get('/api/user', async (c) => {
  const principal = await authenticate(c);
  return c.json({
    githubLogin: principal.login,
    name: principal.login,
    email: '',
    organizations: [{ githubLogin: principal.org, name: principal.org }],
    tokenInfo: { name: principal.tokenName, organization: principal.org },
  });
});

user.get('/api/user/stacks', async (c) => {
  const principal = await authenticate(c);
  const organization = c.req.query('organization');
  if (organization && organization !== principal.org) {
    throw forbidden('this token is scoped to another organization');
  }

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
    stacks.push(summary);
  }

  return c.json({ stacks });
});

user.get('/api/user/organizations/default', async (c) => {
  const principal = await authenticate(c);
  return c.json({ githubLogin: principal.org, name: principal.org });
});
