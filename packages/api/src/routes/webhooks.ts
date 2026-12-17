import { type Context, Hono } from 'hono';
import type { AppEnv } from '../env';
import { authenticate } from '../lib/auth';
import { badRequest, forbidden, notFound } from '../lib/errors';
import { readJson } from '../lib/http';
import { nowIso, randomToken } from '../lib/ids';
import { isValidName } from '../lib/names';
import {
  deliverNow,
  normalizeEvents,
  validateWebhookUrl,
  type WebhookRow,
  webhookId,
} from '../lib/webhooks';
import { audit } from '../store';

export const webhooks = new Hono<AppEnv>();

interface WebhookListRow {
  id: string;
  org: string;
  name: string;
  url: string;
  events: string;
  project: string;
  stack: string;
  created_at: string;
  last_delivery_at: string | null;
  last_status: number | null;
  last_error: string | null;
  pending_deliveries: number;
}

interface CreateWebhookBody {
  name?: string;
  url?: string;
  events?: string[];
  project?: string | null;
  stack?: string | null;
}

async function requireAdmin(c: Context<AppEnv>) {
  const principal = await authenticate(c);
  if (principal.role !== 'admin') {
    throw forbidden('only admin tokens can manage webhooks');
  }
  return principal;
}

function validScope(value: string): boolean {
  return value === '*' || isValidName(value);
}

webhooks.get('/api/v1/webhooks', async (c) => {
  const principal = await requireAdmin(c);
  const { results } = await c.env.DB.prepare(
    `SELECT id, org, name, url, events, project, stack, created_at,
            last_delivery_at, last_status, last_error,
            (SELECT COUNT(*) FROM webhook_deliveries d WHERE d.webhook_id = webhooks.id)
              AS pending_deliveries
       FROM webhooks WHERE org = ? ORDER BY created_at ASC, id ASC`,
  )
    .bind(principal.org)
    .all<WebhookListRow>();
  return c.json({
    webhooks: results.map((row) => ({
      id: row.id,
      org: row.org,
      name: row.name,
      url: row.url,
      events: JSON.parse(row.events) as string[],
      project: row.project,
      stack: row.stack,
      createdAt: row.created_at,
      lastDeliveryAt: row.last_delivery_at,
      lastStatus: row.last_status,
      lastError: row.last_error,
      pendingDeliveries: row.pending_deliveries,
    })),
  });
});

webhooks.post('/api/v1/webhooks', async (c) => {
  const principal = await requireAdmin(c);
  const body = (await readJson<CreateWebhookBody>(c).catch(() => ({}) as CreateWebhookBody)) ?? {};
  const name = body.name?.trim();
  if (!name || !isValidName(name)) {
    throw badRequest('invalid webhook name');
  }
  const url = validateWebhookUrl(body.url ?? '');
  if (!url) {
    throw badRequest('url must be https (or http on loopback)');
  }
  const project = body.project === undefined || body.project === null ? '*' : body.project;
  const stack = body.stack === undefined || body.stack === null ? '*' : body.stack;
  if (!validScope(project) || !validScope(stack)) {
    throw badRequest('invalid project or stack scope');
  }
  const events = normalizeEvents(body.events);
  if (!events) {
    throw badRequest('events contains an unknown event name');
  }
  const id = webhookId();
  const secret = randomToken(32);
  const createdAt = nowIso();
  await c.env.DB.prepare(
    `INSERT INTO webhooks
       (id, org, name, url, secret, events, project, stack, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(id, principal.org, name, url, secret, JSON.stringify(events), project, stack, createdAt)
    .run();
  await audit(c.env.DB, principal.org, principal.login, 'webhook.create', id, {
    name,
    url,
    project,
    stack,
    events,
    token: principal.tokenId,
  });
  return c.json(
    { id, org: principal.org, name, url, secret, events, project, stack, createdAt },
    201,
  );
});

webhooks.post('/api/v1/webhooks/:id/test', async (c) => {
  const principal = await requireAdmin(c);
  const row = await c.env.DB.prepare(
    'SELECT id, org, name, url, secret, events, project, stack FROM webhooks WHERE id = ? AND org = ?',
  )
    .bind(c.req.param('id'), principal.org)
    .first<WebhookRow>();
  if (!row) {
    throw notFound('webhook not found');
  }
  const outcome = await deliverNow(c.env, row, {
    event: 'webhook.test',
    org: row.org,
    project: row.project === '*' ? null : row.project,
    stack: row.stack === '*' ? null : row.stack,
    actor: principal.login,
    tokenId: principal.tokenId,
    data: { message: 'test delivery' },
  });
  return c.json({
    ok: outcome.status >= 200 && outcome.status < 300,
    status: outcome.status,
    error: outcome.error,
  });
});

webhooks.delete('/api/v1/webhooks/:id', async (c) => {
  const principal = await requireAdmin(c);
  const id = c.req.param('id');
  const row = await c.env.DB.prepare('SELECT id FROM webhooks WHERE id = ? AND org = ?')
    .bind(id, principal.org)
    .first<{ id: string }>();
  if (!row) {
    throw notFound('webhook not found');
  }
  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM webhook_deliveries WHERE webhook_id = ?').bind(id),
    c.env.DB.prepare('DELETE FROM webhooks WHERE id = ?').bind(id),
  ]);
  await audit(c.env.DB, principal.org, principal.login, 'webhook.delete', id, {});
  return c.json({ ok: true });
});
