import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MAX_BODY_BYTES,
  HARD_MAX_BODY_BYTES,
  MIN_MAX_BODY_BYTES,
  maxBodyBytes,
  nonNegativeInt,
  positiveInt,
} from '../src/lib/limits';

describe('maxBodyBytes', () => {
  it('uses the default when unset or invalid', () => {
    expect(maxBodyBytes(undefined)).toBe(DEFAULT_MAX_BODY_BYTES);
    expect(maxBodyBytes('')).toBe(DEFAULT_MAX_BODY_BYTES);
    expect(maxBodyBytes('not-a-number')).toBe(DEFAULT_MAX_BODY_BYTES);
  });

  it('clamps values to the supported range', () => {
    expect(maxBodyBytes('0')).toBe(MIN_MAX_BODY_BYTES);
    expect(maxBodyBytes('2000000')).toBe(2_000_000);
    expect(maxBodyBytes('999999999')).toBe(HARD_MAX_BODY_BYTES);
  });
});

describe('integer settings', () => {
  it('parses non-negative values and rejects bad input', () => {
    expect(nonNegativeInt(undefined, 90)).toBe(90);
    expect(nonNegativeInt('0', 90)).toBe(0);
    expect(nonNegativeInt('12', 90)).toBe(12);
    expect(nonNegativeInt('-1', 90)).toBe(90);
    expect(nonNegativeInt('abc', 90)).toBe(90);
  });

  it('requires at least one for positive settings', () => {
    expect(positiveInt('0', 5)).toBe(5);
    expect(positiveInt('3', 5)).toBe(3);
  });
});
