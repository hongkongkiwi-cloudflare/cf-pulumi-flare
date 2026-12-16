import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { loadMasterKey, unwrapKey, wrapKey } from '../src/lib/crypto';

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
