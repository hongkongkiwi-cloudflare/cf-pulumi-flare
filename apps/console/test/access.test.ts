import { describe, expect, it } from 'vitest';
import { clearAccessJwksCache, getAccessJwks, type Jwk, verifyAccessJwt } from '../src/access';

function base64url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function encodeJson(value: unknown): string {
  return base64url(new TextEncoder().encode(JSON.stringify(value)));
}

function toBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

async function makeToken(
  payload: Record<string, unknown>,
  audience: string,
  options: { kid?: string; tamper?: boolean } = {},
): Promise<{ token: string; jwks: Jwk[] }> {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
    'verify',
  ]);
  const publicJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const header = { alg: 'ES256', typ: 'JWT', kid: options.kid ?? 'key-1' };
  const signedPart = `${encodeJson(header)}.${encodeJson({ aud: audience, ...payload })}`;
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      pair.privateKey,
      toBuffer(new TextEncoder().encode(signedPart)),
    ),
  );
  if (options.tamper) {
    signature[0] = (signature[0] ?? 0) ^ 0xff;
  }
  return {
    token: `${signedPart}.${base64url(signature)}`,
    jwks: [{ ...publicJwk, kid: options.kid ?? 'key-1', alg: 'ES256', use: 'sig' }],
  };
}

describe('verifyAccessJwt', () => {
  it('accepts a valid asserted claim for the audience', async () => {
    const now = 1_800_000_000_000;
    const { token, jwks } = await makeToken({ exp: now / 1000 + 60, sub: 'user' }, 'aud-123');
    await expect(verifyAccessJwt(token, { aud: 'aud-123', jwks, now })).resolves.toBe(true);
  });

  it('rejects wrong audience, expired tokens and bad signatures', async () => {
    const now = 1_800_000_000_000;
    const { token, jwks } = await makeToken({ exp: now / 1000 + 60 }, 'aud-123');
    await expect(verifyAccessJwt(token, { aud: 'other', jwks, now })).resolves.toBe(false);

    const expired = await makeToken({ exp: now / 1000 - 1 }, 'aud-123');
    await expect(
      verifyAccessJwt(expired.token, { aud: 'aud-123', jwks: expired.jwks, now }),
    ).resolves.toBe(false);

    const tampered = await makeToken({ exp: now / 1000 + 60 }, 'aud-123', { tamper: true });
    await expect(
      verifyAccessJwt(tampered.token, { aud: 'aud-123', jwks: tampered.jwks, now }),
    ).resolves.toBe(false);
  });

  it('accepts array audiences', async () => {
    const now = 1_800_000_000_000;
    const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
      'sign',
      'verify',
    ]);
    const publicJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
    const signedPart = `${encodeJson({ alg: 'ES256', kid: 'k' })}.${encodeJson({
      aud: ['other', 'aud-123'],
      exp: now / 1000 + 60,
    })}`;
    const signature = new Uint8Array(
      await crypto.subtle.sign(
        { name: 'ECDSA', hash: 'SHA-256' },
        pair.privateKey,
        toBuffer(new TextEncoder().encode(signedPart)),
      ),
    );
    const token = `${signedPart}.${base64url(signature)}`;
    await expect(
      verifyAccessJwt(token, { aud: 'aud-123', jwks: [{ ...publicJwk, kid: 'k' }], now }),
    ).resolves.toBe(true);
  });

  it('rejects garbage', async () => {
    await expect(verifyAccessJwt('not-a-jwt', { aud: 'a', jwks: [] })).resolves.toBe(false);
  });
});

describe('getAccessJwks', () => {
  it('fetches the team certs endpoint and caches the result', async () => {
    clearAccessJwksCache();
    let calls = 0;
    const fakeFetch = (async () => {
      calls += 1;
      return new Response(JSON.stringify({ keys: [{ kty: 'EC', kid: 'k1' }] }), { status: 200 });
    }) as typeof fetch;
    const first = await getAccessJwks('team.cloudflareaccess.com', fakeFetch);
    const second = await getAccessJwks('team.cloudflareaccess.com', fakeFetch);
    expect(calls).toBe(1);
    expect(first).toEqual([{ kty: 'EC', kid: 'k1' }]);
    expect(second).toEqual(first);
  });
});
