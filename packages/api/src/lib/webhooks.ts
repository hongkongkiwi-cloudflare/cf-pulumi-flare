import type { Context } from 'hono';
import type { AppEnv, Env } from '../env';
import { newId, nowIso, randomToken } from './ids';
import { nonNegativeInt, positiveInt } from './limits';

export const ALLOWED_EVENTS = [
  '*',
  'stack.create',
  'stack.delete',
  'stack.rename',
  'stack.import',
  'update.complete',
  'drift.report',
  'dispatch',
] as const;

const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_RETRY_BASE_SECONDS = 30;
const MAX_RETRY_DELAY_SECONDS = 3600;

export interface WebhookRow {
  id: string;
  org: string;
  name: string;
  url: string;
  secret: string;
  events: string;
  project: string;
  stack: string;
}

export interface WebhookEvent {
  event: string;
  org: string;
  project?: string | null;
  stack?: string | null;
  actor: string;
  tokenId?: string;
  data: unknown;
}

export interface DeliveryOutcome {
  status: number;
  error: string | null;
}

export function outcomeOk(outcome: DeliveryOutcome): boolean {
  return outcome.status >= 200 && outcome.status < 300;
}

export function normalizeEvents(input: unknown): string[] | null {
  if (input === undefined || input === null) {
    return ['*'];
  }
  if (!Array.isArray(input)) {
    return null;
  }
  if (input.length === 0) {
    return ['*'];
  }
  const events: string[] = [];
  for (const raw of input) {
    if (typeof raw !== 'string') {
      return null;
    }
    const item = raw.trim();
    if (!(ALLOWED_EVENTS as readonly string[]).includes(item)) {
      return null;
    }
    if (!events.includes(item)) {
      events.push(item);
    }
  }
  return events;
}

export function eventMatches(eventsJson: string, eventName: string): boolean {
  try {
    const events = JSON.parse(eventsJson) as unknown;
    return (
      Array.isArray(events) &&
      events.some((subscribed) => subscribed === '*' || subscribed === eventName)
    );
  } catch {
    return false;
  }
}

export function validateWebhookUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password) {
    return null;
  }
  if (parsed.protocol === 'https:') {
    return trimmed;
  }
  if (
    parsed.protocol === 'http:' &&
    (parsed.hostname === 'localhost' ||
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === '[::1]' ||
      parsed.hostname === '::1')
  ) {
    return trimmed;
  }
  return null;
}

export function retryDelaySeconds(attemptsMade: number, baseSeconds: number): number {
  if (baseSeconds === 0) {
    return 0;
  }
  const shift = Math.min(10, Math.max(0, attemptsMade - 1));
  return Math.min(MAX_RETRY_DELAY_SECONDS, baseSeconds * 2 ** shift);
}

function hex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function signPayload(
  secret: string,
  timestamp: string,
  body: string,
): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = new Uint8Array(
    await crypto.subtle.sign('HMAC', key, encoder.encode(`${timestamp}.${body}`)),
  );
  return `sha256=${hex(signature)}`;
}

function maxAttempts(env: Env): number {
  return positiveInt(env.WEBHOOK_MAX_ATTEMPTS, DEFAULT_MAX_ATTEMPTS);
}

function retryBaseSeconds(env: Env): number {
  return nonNegativeInt(env.WEBHOOK_RETRY_BASE_SECONDS, DEFAULT_RETRY_BASE_SECONDS);
}

function buildPayload(event: WebhookEvent, deliveryId: string, createdAt: string): string {
  return JSON.stringify({
    id: deliveryId,
    event: event.event,
    createdAt,
    org: event.org,
    project: event.project ?? null,
    stack: event.stack ?? null,
    actor: event.actor,
    tokenId: event.tokenId ?? null,
    data: event.data,
  });
}

async function sendEvent(
  env: Env,
  row: WebhookRow,
  deliveryId: string,
  eventName: string,
  body: string,
): Promise<DeliveryOutcome> {
  const timestamp = String(Math.floor(Date.now() / 1000));
  let outcome: DeliveryOutcome;
  try {
    const signature = await signPayload(row.secret, timestamp, body);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    try {
      const response = await fetch(row.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'user-agent': 'cf-pulumi-flare/0.2.0',
          'x-flare-event': eventName,
          'x-flare-delivery': deliveryId,
          'x-flare-timestamp': timestamp,
          'x-flare-signature': signature,
        },
        body,
        signal: controller.signal,
      });
      outcome = { status: response.status, error: null };
    } finally {
      clearTimeout(timer);
    }
  } catch (error) {
    outcome = { status: 0, error: String(error).slice(0, 500) };
  }

  const now = nowIso();
  try {
    await env.DB.prepare(
      `UPDATE webhooks SET last_delivery_at = ?, last_status = ?, last_error = ? WHERE id = ?`,
    )
      .bind(now, outcome.status, outcome.error, row.id)
      .run();
  } catch (error) {
    console.warn('failed to record webhook delivery', error);
  }
  return outcome;
}

async function recordAttempt(
  env: Env,
  deliveryId: string,
  attempts: number,
  outcome: DeliveryOutcome,
): Promise<void> {
  if (outcomeOk(outcome) || attempts >= maxAttempts(env)) {
    await env.DB.prepare('DELETE FROM webhook_deliveries WHERE id = ?').bind(deliveryId).run();
    return;
  }
  const delayMs = retryDelaySeconds(attempts, retryBaseSeconds(env)) * 1000;
  const nextAttemptAt = new Date(Date.now() + delayMs).toISOString();
  await env.DB.prepare(
    `UPDATE webhook_deliveries
        SET attempts = ?, next_attempt_at = ?, last_status = ?, last_error = ?
      WHERE id = ?`,
  )
    .bind(attempts, nextAttemptAt, outcome.status, outcome.error, deliveryId)
    .run();
}

function runBackground(c: Context<AppEnv>, task: Promise<void>): void {
  const guarded = task.catch((error) => {
    console.error('background webhook task failed', error);
  });
  try {
    c.executionCtx.waitUntil(guarded);
  } catch {
    // Unit tests run without an execution context.
    void guarded;
  }
}

/** Queues and asynchronously delivers matching webhooks for an event. */
export async function dispatchEvent(c: Context<AppEnv>, event: WebhookEvent): Promise<void> {
  const env = c.env;
  let rows: WebhookRow[];
  try {
    const result = await env.DB.prepare(
      `SELECT id, org, name, url, secret, events, project, stack
         FROM webhooks WHERE org = ? ORDER BY created_at ASC`,
    )
      .bind(event.org)
      .all<WebhookRow>();
    rows = result.results;
  } catch (error) {
    console.error('webhook lookup failed', error);
    return;
  }

  for (const row of rows) {
    if (row.project !== '*' && row.project !== (event.project ?? '')) {
      continue;
    }
    if (row.stack !== '*' && row.stack !== (event.stack ?? '')) {
      continue;
    }
    if (!eventMatches(row.events, event.event)) {
      continue;
    }
    const deliveryId = randomToken(16);
    const createdAt = nowIso();
    const body = buildPayload(event, deliveryId, createdAt);
    let queued = false;
    try {
      const result = await env.DB.prepare(
        `INSERT INTO webhook_deliveries
           (id, webhook_id, event, payload, attempts, next_attempt_at, created_at)
         VALUES (?, ?, ?, ?, 0, ?, ?)`,
      )
        .bind(deliveryId, row.id, event.event, body, createdAt, createdAt)
        .run();
      queued = result.success;
    } catch (error) {
      console.warn('could not queue webhook delivery', error);
    }
    const task = (async () => {
      const outcome = await sendEvent(env, row, deliveryId, event.event, body);
      if (queued) {
        await recordAttempt(env, deliveryId, 1, outcome);
      }
      if (!outcomeOk(outcome)) {
        console.warn(
          `webhook ${row.id} delivery failed: status=${outcome.status} error=${outcome.error ?? ''}`,
        );
      }
    })();
    runBackground(c, task);
  }
}

/** Sends one test event synchronously without adding it to the retry queue. */
export async function deliverNow(
  env: Env,
  row: WebhookRow,
  event: WebhookEvent,
): Promise<DeliveryOutcome> {
  const deliveryId = randomToken(16);
  const body = buildPayload(event, deliveryId, nowIso());
  return sendEvent(env, row, deliveryId, event.event, body);
}

interface PendingRow {
  id: string;
  event: string;
  payload: string;
  attempts: number;
  webhook_id: string;
  org: string;
  name: string;
  url: string;
  secret: string;
  events: string;
  project: string;
  stack: string;
}

/** Retries due deliveries once each. Returns the number of attempts made. */
export async function retryPendingWebhooks(env: Env, limit: number): Promise<number> {
  const now = nowIso();
  const { results } = await env.DB.prepare(
    `SELECT d.id AS id, d.event AS event, d.payload AS payload, d.attempts AS attempts,
            d.webhook_id AS webhook_id, w.org AS org, w.name AS name, w.url AS url,
            w.secret AS secret, w.events AS events, w.project AS project, w.stack AS stack
       FROM webhook_deliveries d
       JOIN webhooks w ON w.id = d.webhook_id
      WHERE d.next_attempt_at <= ?
      ORDER BY d.next_attempt_at ASC LIMIT ?`,
  )
    .bind(now, limit)
    .all<PendingRow>();

  await env.DB.prepare(
    'DELETE FROM webhook_deliveries WHERE webhook_id NOT IN (SELECT id FROM webhooks)',
  ).run();

  let attempted = 0;
  for (const row of results) {
    const webhook: WebhookRow = {
      id: row.webhook_id,
      org: row.org,
      name: row.name,
      url: row.url,
      secret: row.secret,
      events: row.events,
      project: row.project,
      stack: row.stack,
    };
    const attempts = Math.max(0, row.attempts) + 1;
    const outcome = await sendEvent(env, webhook, row.id, row.event, row.payload);
    await recordAttempt(env, row.id, attempts, outcome);
    attempted += 1;
  }
  return attempted;
}

export function webhookId(): string {
  return newId().slice(0, 16);
}
