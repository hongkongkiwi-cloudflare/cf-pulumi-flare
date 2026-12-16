const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;

export function isValidName(value: unknown): value is string {
  return typeof value === 'string' && NAME_PATTERN.test(value);
}

export function assertName(value: unknown, label: string): string {
  if (!isValidName(value)) {
    throw new Error(`invalid ${label}: ${String(value)}`);
  }
  return value;
}
