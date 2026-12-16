import { type Context, Hono } from 'hono';
import type { AppEnv } from '../env';
import { authenticate, requireWrite } from '../lib/auth';
import { base64ToBytes, bytesToBase64, decryptValue, encryptValue } from '../lib/crypto';
import { forbidden, notFound } from '../lib/errors';
import { readJson } from '../lib/http';
import { findStack } from '../store';
import type {
  BatchEncryptRequest,
  BatchEncryptResponse,
  DecryptValueBatchRequest,
  DecryptValueBatchResponse,
  DecryptValueRequest,
  DecryptValueResponse,
  EncryptValueRequest,
  EncryptValueResponse,
} from '../types';

export const cryptoRoutes = new Hono<AppEnv>();

async function stackFor(c: Context<AppEnv>) {
  const principal = await authenticate(c);
  requireWrite(principal);
  const org = c.req.param('org') as string;
  const project = c.req.param('project') as string;
  const stack = c.req.param('stack') as string;
  if (org !== principal.org) {
    throw forbidden('this token is scoped to another organization');
  }
  const row = await findStack(c.env.DB, org, project, stack);
  if (!row) {
    throw notFound('stack not found');
  }
  return row;
}

cryptoRoutes.post('/api/stacks/:org/:project/:stack/encrypt', async (c) => {
  const row = await stackFor(c);
  const body = await readJson<EncryptValueRequest>(c);
  const ciphertext = await encryptValue(c.env, row.id, base64ToBytes(body.plaintext));
  const response: EncryptValueResponse = { ciphertext: bytesToBase64(ciphertext) };
  return c.json(response);
});

cryptoRoutes.post('/api/stacks/:org/:project/:stack/decrypt', async (c) => {
  const row = await stackFor(c);
  const body = await readJson<DecryptValueRequest>(c);
  const plaintext = await decryptValue(c.env, row.id, base64ToBytes(body.ciphertext));
  const response: DecryptValueResponse = { plaintext: bytesToBase64(plaintext) };
  return c.json(response);
});

cryptoRoutes.post('/api/stacks/:org/:project/:stack/batch-encrypt', async (c) => {
  const row = await stackFor(c);
  const body = await readJson<BatchEncryptRequest>(c);
  const ciphertexts: string[] = [];
  for (const plaintext of body.plaintexts ?? []) {
    const value = await encryptValue(c.env, row.id, base64ToBytes(plaintext));
    ciphertexts.push(bytesToBase64(value));
  }
  const response: BatchEncryptResponse = { ciphertexts };
  return c.json(response);
});

cryptoRoutes.post('/api/stacks/:org/:project/:stack/batch-decrypt', async (c) => {
  const row = await stackFor(c);
  const body = await readJson<DecryptValueBatchRequest>(c);
  const plaintexts: Record<string, string> = {};
  for (const ciphertext of body.ciphertexts ?? []) {
    const value = await decryptValue(c.env, row.id, base64ToBytes(ciphertext));
    plaintexts[ciphertext] = bytesToBase64(value);
  }
  const response: DecryptValueBatchResponse = { plaintexts };
  return c.json(response);
});
