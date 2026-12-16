import type { Env } from '../env';
import { bufferSource } from './bytes';
import { badRequest } from './errors';

const encoder = new TextEncoder();

function b64ToBytes(value: string): Uint8Array {
  const binary = atob(value.trim());
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function base64ToBytes(value: string): Uint8Array {
  return b64ToBytes(value);
}

function bytesToB64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

export function bytesToBase64(bytes: Uint8Array): string {
  return bytesToB64(bytes);
}

export function loadMasterKey(env: Env): Uint8Array {
  const configured = env.ENCRYPTION_MASTER_KEY;
  if (!configured) {
    throw badRequest('ENCRYPTION_MASTER_KEY is not configured');
  }
  const raw = b64ToBytes(configured);
  if (raw.byteLength !== 32) {
    throw badRequest('ENCRYPTION_MASTER_KEY must decode to 32 bytes');
  }
  return raw;
}

async function importAesKey(raw: Uint8Array, usages: KeyUsage[]): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', bufferSource(raw), { name: 'AES-GCM' }, false, usages);
}

export async function wrapKey(master: Uint8Array, dek: Uint8Array, aad: string): Promise<string> {
  const key = await importAesKey(master, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const wrapped = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: bufferSource(encoder.encode(aad)) },
      key,
      bufferSource(dek),
    ),
  );
  const out = new Uint8Array(iv.byteLength + wrapped.byteLength);
  out.set(iv, 0);
  out.set(wrapped, iv.byteLength);
  return bytesToB64(out);
}

export async function unwrapKey(
  master: Uint8Array,
  wrapped: string,
  aad: string,
): Promise<Uint8Array> {
  const key = await importAesKey(master, ['decrypt']);
  const bytes = b64ToBytes(wrapped);
  const iv = bytes.slice(0, 12);
  const payload = bytes.slice(12);
  try {
    const plaintext = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: bufferSource(encoder.encode(aad)) },
      key,
      bufferSource(payload),
    );
    return new Uint8Array(plaintext);
  } catch {
    throw badRequest('unable to unwrap the stack key');
  }
}

/**
 * Returns the stack's data encryption key, creating and wrapping one on first
 * use. The D1 primary key makes concurrent creation safe: the loser re-reads.
 */
export async function getStackDek(env: Env, stackId: string): Promise<Uint8Array> {
  const existing = await env.DB.prepare('SELECT wrapped_key FROM stack_keys WHERE stack_id = ?')
    .bind(stackId)
    .first<{ wrapped_key: string }>();

  const master = loadMasterKey(env);
  if (existing) {
    return unwrapKey(master, existing.wrapped_key, stackId);
  }

  const dek = crypto.getRandomValues(new Uint8Array(32));
  const wrapped = await wrapKey(master, dek, stackId);
  await env.DB.prepare(
    'INSERT OR IGNORE INTO stack_keys (stack_id, wrapped_key, created_at) VALUES (?, ?, ?)',
  )
    .bind(stackId, wrapped, new Date().toISOString())
    .run();

  const stored = await env.DB.prepare('SELECT wrapped_key FROM stack_keys WHERE stack_id = ?')
    .bind(stackId)
    .first<{ wrapped_key: string }>();
  if (!stored) {
    throw badRequest('unable to persist the stack key');
  }
  return unwrapKey(master, stored.wrapped_key, stackId);
}

/** Ciphertext layout: version byte 1, 12-byte IV, AES-GCM ciphertext. */
export async function encryptValue(
  env: Env,
  stackId: string,
  plaintext: Uint8Array,
): Promise<Uint8Array> {
  const dek = await getStackDek(env, stackId);
  const key = await importAesKey(dek, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: bufferSource(encoder.encode(stackId)) },
      key,
      bufferSource(plaintext),
    ),
  );
  const out = new Uint8Array(1 + iv.byteLength + ciphertext.byteLength);
  out[0] = 1;
  out.set(iv, 1);
  out.set(ciphertext, 1 + iv.byteLength);
  return out;
}

export async function decryptValue(
  env: Env,
  stackId: string,
  value: Uint8Array,
): Promise<Uint8Array> {
  if (value.byteLength < 1 + 12 + 16 || value[0] !== 1) {
    throw badRequest('unsupported ciphertext format');
  }
  const dek = await getStackDek(env, stackId);
  const key = await importAesKey(dek, ['decrypt']);
  const iv = value.slice(1, 13);
  const ciphertext = value.slice(13);
  try {
    const plaintext = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: bufferSource(encoder.encode(stackId)) },
      key,
      bufferSource(ciphertext),
    );
    return new Uint8Array(plaintext);
  } catch {
    throw badRequest('unable to decrypt the value');
  }
}
