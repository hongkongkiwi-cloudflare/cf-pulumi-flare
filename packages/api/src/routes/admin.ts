import { Hono } from 'hono';
import type { AppEnv } from '../env';
import { authenticate } from '../lib/auth';
import { rewrapAllStackKeys } from '../lib/crypto';
import { forbidden } from '../lib/errors';
import { audit } from '../store';

export const admin = new Hono<AppEnv>();

admin.post('/api/v1/admin/rotate-key', async (c) => {
  const principal = await authenticate(c);
  if (principal.role !== 'admin') {
    throw forbidden('only admin tokens can rotate the master key');
  }
  const rotated = await rewrapAllStackKeys(c.env);
  await audit(c.env.DB, principal.org, principal.login, 'crypto.rotate', 'master-key', { rotated });
  return c.json({ rotated });
});
