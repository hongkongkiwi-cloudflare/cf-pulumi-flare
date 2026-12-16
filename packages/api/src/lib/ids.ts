const BASE64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

export function randomToken(bytes = 32): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return base64url(buf);
}

export function base64url(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i] ?? 0;
    const b = bytes[i + 1];
    const c = bytes[i + 2];
    out += BASE64URL[a >> 2];
    out += BASE64URL[((a & 3) << 4) | ((b ?? 0) >> 4)];
    if (b !== undefined) {
      out += BASE64URL[((b & 15) << 2) | ((c ?? 0) >> 6)];
    }
    if (c !== undefined) {
      out += BASE64URL[c & 63];
    }
  }
  return out;
}

export function fromBase64url(value: string): Uint8Array {
  const cleaned = value.replace(/=+$/, '');
  const bytes: number[] = [];
  let bits = 0;
  let buffer = 0;
  for (const char of cleaned) {
    const index = BASE64URL.indexOf(char);
    if (index === -1) {
      throw new Error('invalid base64url input');
    }
    buffer = (buffer << 6) | index;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >> bits) & 0xff);
    }
  }
  return new Uint8Array(bytes);
}

export function newId(): string {
  return crypto.randomUUID().replace(/-/g, '');
}

export function tokenId(): string {
  return newId().slice(0, 12);
}

export function nowIso(): string {
  return new Date().toISOString();
}
