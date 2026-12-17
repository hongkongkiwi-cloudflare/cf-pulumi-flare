export const DEFAULT_MAX_BODY_BYTES = 90 * 1024 * 1024;
export const MIN_MAX_BODY_BYTES = 1024 * 1024;
export const HARD_MAX_BODY_BYTES = 100 * 1024 * 1024;

/** Parses MAX_CHECKPOINT_BYTES and clamps it to a safe range. */
export function maxBodyBytes(configured: string | undefined): number {
  if (!configured?.trim()) {
    return DEFAULT_MAX_BODY_BYTES;
  }
  const parsed = Number(configured.trim());
  if (!Number.isFinite(parsed)) {
    return DEFAULT_MAX_BODY_BYTES;
  }
  return Math.min(HARD_MAX_BODY_BYTES, Math.max(MIN_MAX_BODY_BYTES, Math.floor(parsed)));
}

/** Parses a non-negative integer setting, falling back to the default. */
export function nonNegativeInt(configured: string | undefined, fallback: number): number {
  if (configured === undefined || configured.trim() === '') {
    return fallback;
  }
  const parsed = Number(configured.trim());
  if (!Number.isFinite(parsed) || parsed < 0) {
    return fallback;
  }
  return Math.floor(parsed);
}

export function positiveInt(configured: string | undefined, fallback: number): number {
  const value = nonNegativeInt(configured, fallback);
  return value >= 1 ? value : fallback;
}
