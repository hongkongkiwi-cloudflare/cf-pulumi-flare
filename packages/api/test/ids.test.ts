import { describe, expect, it } from 'vitest';
import { base64url, fromBase64url, randomToken, tokenId } from '../src/lib/ids';

describe('base64url', () => {
  it('round-trips arbitrary bytes without padding', () => {
    for (const length of [0, 1, 2, 3, 16, 32, 33]) {
      const bytes = crypto.getRandomValues(new Uint8Array(length));
      const encoded = base64url(bytes);
      expect(encoded).not.toContain('=');
      expect(encoded).not.toMatch(/[+/]/);
      expect([...fromBase64url(encoded)]).toEqual([...bytes]);
    }
  });

  it('rejects invalid characters', () => {
    expect(() => fromBase64url('not base64!')).toThrow();
  });
});

describe('randomToken', () => {
  it('produces URL-safe 32-byte secrets by default', () => {
    const token = randomToken();
    expect(token).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(fromBase64url(token).byteLength).toBe(32);
    expect(randomToken()).not.toBe(token);
  });
});

describe('tokenId', () => {
  it('is 12 hex characters', () => {
    expect(tokenId()).toMatch(/^[0-9a-f]{12}$/);
  });
});
