export interface Jwk extends JsonWebKey {
  kid?: string;
  alg?: string;
  use?: string;
}

export interface AccessJwtOptions {
  aud: string;
  jwks: Jwk[];
  now?: number;
}

const decoder = new TextDecoder();

function base64urlToBytes(value: string): Uint8Array {
  const pad = value.length % 4 ? '='.repeat(4 - (value.length % 4)) : '';
  const binary = atob(value.replace(/-/g, '+').replace(/_/g, '/') + pad);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function toBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function parseSegment(value: string): Record<string, unknown> | null {
  try {
    return JSON.parse(decoder.decode(base64urlToBytes(value))) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function audienceMatches(aud: unknown, expected: string): boolean {
  if (typeof aud === 'string') {
    return aud === expected;
  }
  return Array.isArray(aud) && aud.includes(expected);
}

/**
 * Verifies a Cloudflare Access application token (cf-access-jwt-assertion).
 * Checks the algorithm, audience, expiry and ECDSA P-256 signature against the
 * team's JWKS.
 */
export async function verifyAccessJwt(token: string, options: AccessJwtOptions): Promise<boolean> {
  const parts = token.split('.');
  if (parts.length !== 3) {
    return false;
  }
  const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];
  const header = parseSegment(headerPart);
  const payload = parseSegment(payloadPart);
  if (!header || !payload || header.alg !== 'ES256') {
    return false;
  }
  if (!audienceMatches(payload.aud, options.aud)) {
    return false;
  }
  const now = options.now ?? Date.now();
  if (typeof payload.exp !== 'number' || payload.exp * 1000 <= now) {
    return false;
  }

  const kid = typeof header.kid === 'string' ? header.kid : null;
  const candidates = options.jwks.filter(
    (jwk) => jwk.kty === 'EC' && (kid === null || jwk.kid === kid),
  );
  const data = new TextEncoder().encode(`${headerPart}.${payloadPart}`);
  let signature: Uint8Array;
  try {
    signature = base64urlToBytes(signaturePart);
  } catch {
    return false;
  }

  for (const jwk of candidates) {
    try {
      const key = await crypto.subtle.importKey(
        'jwk',
        jwk,
        { name: 'ECDSA', namedCurve: 'P-256' },
        false,
        ['verify'],
      );
      const verified = await crypto.subtle.verify(
        { name: 'ECDSA', hash: 'SHA-256' },
        key,
        toBuffer(signature),
        toBuffer(data),
      );
      if (verified) {
        return true;
      }
    } catch {
      // malformed key; try the next one
    }
  }
  return false;
}

interface JwksCacheEntry {
  expiresAt: number;
  keys: Jwk[];
}

const jwksCache = new Map<string, JwksCacheEntry>();
const JWKS_TTL_MS = 60 * 60 * 1000;

export async function getAccessJwks(
  teamDomain: string,
  fetchImpl: typeof fetch = fetch,
): Promise<Jwk[]> {
  const cached = jwksCache.get(teamDomain);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.keys;
  }
  const domain = teamDomain.replace(/^https?:\/\//, '').replace(/\/$/, '');
  const response = await fetchImpl(`https://${domain}/cdn-cgi/access/certs`);
  if (!response.ok) {
    throw new Error(`Access JWKS request failed: ${response.status}`);
  }
  const body = (await response.json()) as { keys?: Jwk[] };
  const keys = Array.isArray(body.keys) ? body.keys : [];
  jwksCache.set(teamDomain, { expiresAt: Date.now() + JWKS_TTL_MS, keys });
  return keys;
}

export function clearAccessJwksCache(): void {
  jwksCache.clear();
}
