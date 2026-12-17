import type { Env } from '../env';
import { bufferSource } from './bytes';
import { badRequest } from './errors';

const encoder = new TextEncoder();

function b64ToBytes(value: string): Uint8Array {
  let binary: string;
  try {
    binary = atob(value.trim());
  } catch {
    throw badRequest('invalid base64 value');
  }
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

function parseMasterKey(value: string | undefined, label: string): Uint8Array {
  if (!value) {
    throw badRequest(`${label} is not configured`);
  }
  const raw = b64ToBytes(value);
  if (raw.byteLength !== 32) {
    throw badRequest(`${label} must decode to 32 bytes`);
  }
  return raw;
}

export function loadMasterKey(env: Env): Uint8Array {
  return parseMasterKey(env.ENCRYPTION_MASTER_KEY, 'ENCRYPTION_MASTER_KEY');
}

export function loadPreviousMasterKey(env: Env): Uint8Array | null {
  if (!env.ENCRYPTION_MASTER_KEY_PREVIOUS) {
    return null;
  }
  return parseMasterKey(env.ENCRYPTION_MASTER_KEY_PREVIOUS, 'ENCRYPTION_MASTER_KEY_PREVIOUS');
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
  if (bytes.byteLength < 12 + 16) {
    throw badRequest('invalid wrapped key format');
  }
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
 * Tries each key in order. Used during master-key rotation so values wrapped
 * under the previous key still decrypt while rows are being rewrapped.
 */
export async function unwrapWithKeys(
  keys: Uint8Array[],
  wrapped: string,
  aad: string,
): Promise<{ key: Uint8Array; index: number }> {
  for (let index = 0; index < keys.length; index += 1) {
    const key = keys[index];
    if (!key) {
      continue;
    }
    try {
      return { key: await unwrapKey(key, wrapped, aad), index };
    } catch {
      // try the next key
    }
  }
  throw badRequest('unable to unwrap the stack key');
}

export function masterKeyRing(env: Env): Uint8Array[] {
  const current = loadMasterKey(env);
  const previous = loadPreviousMasterKey(env);
  return previous ? [current, previous] : [current];
}

/**
 * Returns the stack's data encryption key, creating and wrapping one on first
 * use. The D1 primary key makes concurrent creation safe: the loser re-reads.
 * Keys wrapped under ENCRYPTION_MASTER_KEY_PREVIOUS are rewrapped lazily.
 */
export async function getStackDek(env: Env, stackId: string): Promise<Uint8Array> {
  const existing = await env.DB.prepare('SELECT wrapped_key FROM stack_keys WHERE stack_id = ?')
    .bind(stackId)
    .first<{ wrapped_key: string }>();

  const [current, previous] = masterKeyRing(env) as [Uint8Array, Uint8Array | undefined];
  if (!current) {
    throw badRequest('ENCRYPTION_MASTER_KEY is not configured');
  }
  if (existing) {
    const { key, index } = await unwrapWithKeys(
      previous ? [current, previous] : [current],
      existing.wrapped_key,
      stackId,
    );
    if (index > 0) {
      const rewrapped = await wrapKey(current, key, stackId);
      await env.DB.prepare('UPDATE stack_keys SET wrapped_key = ? WHERE stack_id = ?')
        .bind(rewrapped, stackId)
        .run();
    }
    return key;
  }

  const dek = crypto.getRandomValues(new Uint8Array(32));
  const wrapped = await wrapKey(current, dek, stackId);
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
  const resolved = await unwrapWithKeys(
    previous ? [current, previous] : [current],
    stored.wrapped_key,
    stackId,
  );
  return resolved.key;
}

/**
 * Rewraps every stack key under the current master key. Requires
 * ENCRYPTION_MASTER_KEY_PREVIOUS and a different current key.
 */
export async function rewrapAllStackKeys(env: Env): Promise<number> {
  const current = loadMasterKey(env);
  const previous = loadPreviousMasterKey(env);
  if (!previous) {
    throw badRequest('set ENCRYPTION_MASTER_KEY_PREVIOUS before rotating');
  }
  if (previous.byteLength === current.byteLength && previous.every((b, i) => b === current[i])) {
    throw badRequest('ENCRYPTION_MASTER_KEY and ENCRYPTION_MASTER_KEY_PREVIOUS are identical');
  }

  let rewrapped = 0;
  let cursor = '';
  for (;;) {
    const { results } = await env.DB.prepare(
      `SELECT stack_id, wrapped_key FROM stack_keys WHERE stack_id > ? ORDER BY stack_id LIMIT 200`,
    )
      .bind(cursor)
      .all<{ stack_id: string; wrapped_key: string }>();
    if (results.length === 0) {
      break;
    }
    for (const row of results) {
      const { key } = await unwrapWithKeys([current, previous], row.wrapped_key, row.stack_id);
      const next = await wrapKey(current, key, row.stack_id);
      await env.DB.prepare('UPDATE stack_keys SET wrapped_key = ? WHERE stack_id = ?')
        .bind(next, row.stack_id)
        .run();
      rewrapped += 1;
      cursor = row.stack_id;
    }
    if (results.length < 200) {
      break;
    }
  }
  return rewrapped;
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
