import type { Context, Next } from 'hono';
import type { AppEnv, Principal } from '../env';
import type { UpdateRowDb } from '../store';
import { bufferSource } from './bytes';
import { forbidden, unauthorized } from './errors';

const TOKEN_PREFIX = 'flare_';
const encoder = new TextEncoder();

export async function sha256Hex(value: string | Uint8Array): Promise<string> {
  const bytes = typeof value === 'string' ? encoder.encode(value) : value;
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bufferSource(bytes)));
  return [...digest].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Length-independent comparison for equal-length hex digests. */
export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export function parseAccessToken(raw: string): { id: string; secret: string } | null {
  if (raw.length === 0 || raw.length > 512 || /\s/.test(raw) || !raw.startsWith(TOKEN_PREFIX)) {
    return null;
  }
  const body = raw.slice(TOKEN_PREFIX.length);
  const dot = body.indexOf('.');
  if (dot <= 0 || dot === body.length - 1) {
    return null;
  }
  const id = body.slice(0, dot);
  const secret = body.slice(dot + 1);
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id) || secret.includes('.')) {
    return null;
  }
  return { id, secret };
}

export function createAccessToken(id: string, secret: string): string {
  return `${TOKEN_PREFIX}${id}.${secret}`;
}

interface TokenRow {
  id: string;
  secret_hash: string;
  name: string;
  login: string;
  org: string;
  role: string;
  revoked_at: string | null;
}

export async function authenticate(c: Context<AppEnv>): Promise<Principal> {
  const header = c.req.header('authorization') ?? '';
  const match = /^\s*(token|bearer)\s+(\S+)\s*$/i.exec(header);
  if (!match?.[2]) {
    throw unauthorized('missing access token');
  }
  const parsed = parseAccessToken(match[2]);
  if (!parsed) {
    throw unauthorized('invalid access token format');
  }

  const row = await c.env.DB.prepare(
    'SELECT id, secret_hash, name, login, org, role, revoked_at FROM tokens WHERE id = ?',
  )
    .bind(parsed.id)
    .first<TokenRow>();

  if (!row || row.revoked_at) {
    throw unauthorized('unknown or revoked access token');
  }

  const candidate = await sha256Hex(parsed.secret);
  if (!timingSafeEqual(candidate, row.secret_hash)) {
    throw unauthorized('invalid access token');
  }

  if (row.role !== 'read' && row.role !== 'write' && row.role !== 'admin') {
    throw unauthorized('invalid token role');
  }
  const principal: Principal = {
    tokenId: row.id,
    login: row.login,
    org: row.org,
    role: row.role,
    tokenName: row.name,
  };

  c.set('principal', principal);

  // Best-effort usage tracking, limited to one write per token per 5 minutes.
  const now = new Date().toISOString();
  const cutoff = new Date(Date.now() - 5 * 60 * 1000).toISOString();
  try {
    c.executionCtx.waitUntil(
      c.env.DB.prepare(
        `UPDATE tokens SET last_used_at = ?
          WHERE id = ? AND (last_used_at IS NULL OR last_used_at < ?)`,
      )
        .bind(now, row.id, cutoff)
        .run(),
    );
  } catch {
    // No execution context in unit tests; token usage tracking is best effort.
  }

  return principal;
}

export function requireWrite(principal: Principal): void {
  if (principal.role === 'read') {
    throw forbidden('this token is read-only');
  }
}

/** Access-token middleware. */
export async function withAccessToken(c: Context<AppEnv>, next: Next): Promise<void> {
  await authenticate(c);
  await next();
}

interface LeaseRow {
  update_id: string;
  stack_id: string;
  token_hash: string;
  expires_at: string;
  closed_at: string | null;
}

/**
 * Verifies the update-token header against the update's open lease. Checkpoint,
 * event, lease and completion calls use this token, not the access token.
 */
export async function authenticateUpdate(
  c: Context<AppEnv>,
  _kind: string,
  updateId: string,
): Promise<UpdateRowDb> {
  const header = c.req.header('authorization') ?? '';
  const match = /^\s*update-token\s+(\S+)\s*$/i.exec(header);
  if (!match?.[1]) {
    throw unauthorized('missing update token');
  }

  const update = await c.env.DB.prepare(
    `SELECT id, stack_id, kind, status, version, started_at, finished_at, message, environment,
            actor, result, resource_count, resource_changes, checkpoint_key, checkpoint_seq,
            events_key, dry_run, created_at
       FROM updates WHERE id = ?`,
  )
    .bind(updateId)
    .first<UpdateRowDb>();

  if (!update) {
    throw unauthorized('unknown update');
  }

  const org = c.req.param('org');
  const project = c.req.param('project');
  const stack = c.req.param('stack');
  if (org && project && stack) {
    const target = await c.env.DB.prepare('SELECT org, project, stack FROM stacks WHERE id = ?')
      .bind(update.stack_id)
      .first<{ org: string; project: string; stack: string }>();
    if (!target || target.org !== org || target.project !== project || target.stack !== stack) {
      throw unauthorized('update does not belong to this stack');
    }
  }

  const lease = await c.env.DB.prepare(
    'SELECT update_id, stack_id, token_hash, expires_at, closed_at FROM update_leases WHERE update_id = ?',
  )
    .bind(updateId)
    .first<LeaseRow>();

  if (!lease || lease.closed_at) {
    throw unauthorized('the update lease is closed');
  }
  if (Date.parse(lease.expires_at) <= Date.now()) {
    throw unauthorized('the update lease has expired');
  }

  const candidate = await sha256Hex(match[1]);
  if (!timingSafeEqual(candidate, lease.token_hash)) {
    throw unauthorized('invalid update token');
  }

  return update;
}
