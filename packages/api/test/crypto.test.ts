import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import {
  base64ToBytes,
  loadMasterKey,
  masterKeyRing,
  unwrapKey,
  unwrapWithKeys,
  wrapKey,
} from '../src/lib/crypto';

function master(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(32));
}

describe('envelope keys', () => {
  it('wraps and unwraps a data key', async () => {
    const kek = master();
    const dek = crypto.getRandomValues(new Uint8Array(32));
    const wrapped = await wrapKey(kek, dek, 'stack-a');
    expect(wrapped).not.toContain('-');
    expect([...(await unwrapKey(kek, wrapped, 'stack-a'))]).toEqual([...dek]);
  });

  it('binds the wrapped key to its stack id', async () => {
    const kek = master();
    const dek = crypto.getRandomValues(new Uint8Array(32));
    const wrapped = await wrapKey(kek, dek, 'stack-a');
    await expect(unwrapKey(kek, wrapped, 'stack-b')).rejects.toThrow();
  });

  it('rejects a tampered wrapped key', async () => {
    const kek = master();
    const dek = crypto.getRandomValues(new Uint8Array(32));
    const wrapped = await wrapKey(kek, dek, 'stack-a');
    const bytes = Buffer.from(wrapped, 'base64');
    bytes[0] = (bytes[0] ?? 0) ^ 0xff;
    await expect(unwrapKey(kek, bytes.toString('base64'), 'stack-a')).rejects.toThrow();
  });
});

describe('master key rotation', () => {
  const encode = (key: Uint8Array) => Buffer.from(key).toString('base64');

  it('orders the ring as current then previous', () => {
    const current = master();
    const previous = master();
    const ring = masterKeyRing({
      ENCRYPTION_MASTER_KEY: encode(current),
      ENCRYPTION_MASTER_KEY_PREVIOUS: encode(previous),
    } as Env);
    expect(ring).toHaveLength(2);
    expect(ring[0]).toEqual(current);
    expect(ring[1]).toEqual(previous);
  });

  it('opens a previous-key wrap, then re-wraps under the current key', async () => {
    const current = master();
    const previous = master();
    const dek = crypto.getRandomValues(new Uint8Array(32));

    const oldWrapped = await wrapKey(previous, dek, 'stack-a');
    await expect(unwrapKey(current, oldWrapped, 'stack-a')).rejects.toThrow();

    const opened = await unwrapWithKeys([current, previous], oldWrapped, 'stack-a');
    expect(opened.index).toBe(1);
    expect([...opened.key]).toEqual([...dek]);

    const rewrapped = await wrapKey(current, opened.key, 'stack-a');
    const verified = await unwrapWithKeys([current], rewrapped, 'stack-a');
    expect(verified.index).toBe(0);
    expect([...verified.key]).toEqual([...dek]);
  });
});

describe('base64 input', () => {
  it('rejects malformed base64 as a bad request instead of crashing', () => {
    expect(() => base64ToBytes('not base64!')).toThrow(/invalid base64/);
  });
});

describe('loadMasterKey', () => {
  it('requires a base64 32-byte key', () => {
    const key = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64');
    expect(loadMasterKey({ ENCRYPTION_MASTER_KEY: key } as Env).byteLength).toBe(32);
    expect(() => loadMasterKey({} as Env)).toThrow(/ENCRYPTION_MASTER_KEY/);
    expect(() =>
      loadMasterKey({ ENCRYPTION_MASTER_KEY: Buffer.from('short').toString('base64') } as Env),
    ).toThrow(/32 bytes/);
  });
});
