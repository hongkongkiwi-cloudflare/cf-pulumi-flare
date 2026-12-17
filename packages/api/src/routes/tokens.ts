import { Hono } from 'hono';
import type { AppEnv } from '../env';
import { authenticate, createAccessToken, sha256Hex } from '../lib/auth';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors';
import { readJson } from '../lib/http';
import { nowIso, randomToken, tokenId } from '../lib/ids';
import { isValidName } from '../lib/names';
import { audit } from '../store';

export const tokens = new Hono<AppEnv>();

const ROLES = ['read', 'write', 'admin'] as const;
type Role = (typeof ROLES)[number];

function isRole(value: unknown): value is Role {
  return typeof value === 'string' && (ROLES as readonly string[]).includes(value);
}

tokens.post('/api/v1/tokens', async (c) => {
  const principal = await authenticate(c);
  if (principal.role !== 'admin') {
    throw forbidden('only admin tokens can create tokens');
  }

  const body = await readJson<{ name?: string; role?: string; login?: string }>(c).catch(
    () => ({}) as { name?: string; role?: string; login?: string },
  );
  const name = (body.name ?? 'token').trim();
  if (!isValidName(name)) {
    throw badRequest('invalid token name');
  }
  const requestedRole = body.role ?? 'write';
  if (!isRole(requestedRole)) {
    throw badRequest('role must be read, write, or admin');
  }
  const role: Role = requestedRole;
  const login = (body.login ?? principal.login).trim();
  if (!isValidName(login)) {
    throw badRequest('invalid token login');
  }

  const id = tokenId();
  const secret = randomToken(32);
  const createdAt = nowIso();
  await c.env.DB.prepare(
    `INSERT INTO tokens (id, secret_hash, name, login, org, role, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(id, await sha256Hex(secret), name, login, principal.org, role, createdAt)
    .run();
  await audit(c.env.DB, principal.org, principal.login, 'token.create', id, { name, role });

  return c.json({
    token: createAccessToken(id, secret),
    id,
    name,
    login,
    org: principal.org,
    role,
    createdAt,
  });
});

tokens.delete('/api/v1/tokens/:id', async (c) => {
  const principal = await authenticate(c);
  if (principal.role !== 'admin') {
    throw forbidden('only admin tokens can revoke tokens');
  }
  const id = c.req.param('id');
  const target = await c.env.DB.prepare('SELECT id, role, org, revoked_at FROM tokens WHERE id = ?')
    .bind(id)
    .first<{ id: string; role: string; org: string; revoked_at: string | null }>();
  if (!target || target.org !== principal.org) {
    throw notFound('token not found');
  }
  if (target.revoked_at) {
    return c.json({ revoked: true, id });
  }

  if (target.role === 'admin') {
    const admins = await c.env.DB.prepare(
      `SELECT COUNT(*) AS count FROM tokens
        WHERE org = ? AND role = 'admin' AND revoked_at IS NULL`,
    )
      .bind(principal.org)
      .first<{ count: number }>();
    if ((admins?.count ?? 0) <= 1) {
      throw conflict('cannot revoke the last admin token');
    }
  }

  await c.env.DB.prepare('UPDATE tokens SET revoked_at = ? WHERE id = ?').bind(nowIso(), id).run();
  await audit(c.env.DB, principal.org, principal.login, 'token.revoke', id, {});
  return c.json({ revoked: true, id });
});

tokens.patch('/api/v1/tokens/:id', async (c) => {
  const principal = await authenticate(c);
  if (principal.role !== 'admin') {
    throw forbidden('only admin tokens can change tokens');
  }
  const id = c.req.param('id');
  const body = await readJson<{ name?: string; role?: string }>(c).catch(
    () => ({}) as { name?: string; role?: string },
  );
  const target = await c.env.DB.prepare(
    'SELECT id, org, role, name, revoked_at FROM tokens WHERE id = ?',
  )
    .bind(id)
    .first<{ id: string; org: string; role: string; name: string; revoked_at: string | null }>();
  if (!target || target.org !== principal.org) {
    throw notFound('token not found');
  }
  const role = body.role === undefined ? target.role : body.role;
  if (!isRole(role)) {
    throw badRequest('role must be read, write, or admin');
  }
  const name = body.name === undefined ? target.name : body.name.trim();
  if (!isValidName(name)) {
    throw badRequest('invalid token name');
  }
  if (!target.revoked_at && role !== 'admin' && target.role === 'admin') {
    const admins = await c.env.DB.prepare(
      `SELECT COUNT(*) AS count FROM tokens
        WHERE org = ? AND role = 'admin' AND revoked_at IS NULL`,
    )
      .bind(principal.org)
      .first<{ count: number }>();
    if ((admins?.count ?? 0) <= 1) {
      throw conflict('cannot demote the last admin token');
    }
  }
  await c.env.DB.prepare('UPDATE tokens SET name = ?, role = ? WHERE id = ?')
    .bind(name, role, id)
    .run();
  await audit(c.env.DB, principal.org, principal.login, 'token.update', id, { role });
  return c.json({ updated: true, id, role });
});
