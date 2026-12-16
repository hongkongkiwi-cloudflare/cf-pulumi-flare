import { describe, expect, it } from 'vitest';
import { createAccessToken, parseAccessToken, sha256Hex, timingSafeEqual } from '../src/lib/auth';

describe('access tokens', () => {
  it('parses the flare_<id>.<secret> form', () => {
    const token = createAccessToken('0123456789ab', 'secret-value');
    expect(parseAccessToken(token)).toEqual({ id: '0123456789ab', secret: 'secret-value' });
  });

  it('rejects malformed values', () => {
    for (const value of ['', 'flare_', 'flare_onlyid', 'flare_.secret', 'other_1.x']) {
      expect(parseAccessToken(value)).toBeNull();
    }
  });
});

describe('sha256Hex', () => {
  it('matches the FIPS 180-4 vector for "abc"', async () => {
    expect(await sha256Hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });
});

describe('timingSafeEqual', () => {
  it('compares equal-length strings without early exit', () => {
    expect(timingSafeEqual('abcd', 'abcd')).toBe(true);
    expect(timingSafeEqual('abcd', 'abce')).toBe(false);
    expect(timingSafeEqual('abc', 'abcd')).toBe(false);
  });
});
