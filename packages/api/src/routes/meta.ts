import { Hono } from 'hono';
import type { AppEnv } from '../env';
import { createAccessToken, sha256Hex, timingSafeEqual } from '../lib/auth';
import { badRequest, forbidden, unauthorized } from '../lib/errors';
import { readJson } from '../lib/http';
import { newId, nowIso, randomToken, tokenId } from '../lib/ids';
import { isValidName } from '../lib/names';
import type { CapabilitiesResponse } from '../types';

export const meta = new Hono<AppEnv>();

meta.get('/health', async (c) => {
  const version = c.env.API_VERSION ?? '0.2.0';
  let d1 = false;
  let r2 = false;
  try {
    await c.env.DB.prepare('SELECT 1').first();
    d1 = true;
  } catch {
    // Report the failed check without exposing internals.
  }
  try {
    await c.env.BUCKET.head('health');
    r2 = true;
  } catch {
    // R2 connectivity or binding failure.
  }
  const ok = d1 && r2;
  return c.json({ ok, version, checks: { d1, r2 } }, ok ? 200 : 503);
});

meta.get('/api/capabilities', (c) => {
  const capabilities: CapabilitiesResponse['capabilities'] = [];
  if (c.env.ENABLE_BEGIN_UPDATE !== '0') {
    capabilities.push({ capability: 'begin-update', version: 1 });
  }
  return c.json({ capabilities });
});

interface SetupRequest {
  org?: string;
  login?: string;
  tokenName?: string;
  role?: 'read' | 'write' | 'admin';
}

meta.post('/api/setup', async (c) => {
  const expected = c.env.BOOTSTRAP_TOKEN;
  if (!expected) {
    throw forbidden('bootstrap is disabled: BOOTSTRAP_TOKEN is not set');
  }

  const header = c.req.header('authorization') ?? '';
  const presented = /^\s*bearer\s+(.+)\s*$/i.exec(header)?.[1];
  if (!presented) {
    throw unauthorized('missing bootstrap token');
  }

  const [a, b] = await Promise.all([sha256Hex(presented), sha256Hex(expected)]);
  if (!timingSafeEqual(a, b)) {
    throw unauthorized('invalid bootstrap token');
  }

  const body = await readJson<SetupRequest>(c).catch(() => ({}) as SetupRequest);
  const org = body.org ?? 'default';
  if (!isValidName(org)) {
    throw badRequest('invalid organization name');
  }
  const login = body.login ?? 'admin';
  if (!isValidName(login)) {
    throw badRequest('invalid login name');
  }
  const role = body.role ?? 'admin';
  if (role !== 'read' && role !== 'write' && role !== 'admin') {
    throw badRequest('invalid role');
  }
  const tokenName = body.tokenName ?? 'bootstrap';
  if (!isValidName(tokenName)) {
    throw badRequest('invalid token name');
  }

  const createdAt = nowIso();
  await c.env.DB.prepare(
    'INSERT OR IGNORE INTO organizations (name, display_name, created_at) VALUES (?, ?, ?)',
  )
    .bind(org, org, createdAt)
    .run();

  const id = tokenId();
  const secret = randomToken(32);
  await c.env.DB.prepare(
    `INSERT INTO tokens (id, secret_hash, name, login, org, role, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(id, await sha256Hex(secret), tokenName, login, org, role, createdAt)
    .run();

  await c.env.DB.prepare(
    `INSERT INTO audit (id, org, actor, action, subject, detail, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(newId(), org, login, 'token.create', `${id}`, '{}', createdAt)
    .run();

  return c.json({
    token: createAccessToken(id, secret),
    org,
    login,
    role,
  });
});
