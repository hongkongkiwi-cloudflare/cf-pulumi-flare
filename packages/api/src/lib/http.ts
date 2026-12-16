import type { Context } from 'hono';
import type { AppEnv } from '../env';
import { badRequest } from './errors';

const MAX_BODY_BYTES = 90 * 1024 * 1024;

/**
 * Reads a JSON request body, transparently decompressing gzip. The Pulumi CLI
 * gzips checkpoint, event and batch-encrypt payloads.
 */
export async function readJson<T>(c: Context<AppEnv>): Promise<T> {
  const body = c.req.raw.body;
  if (!body) {
    throw badRequest('request body is required');
  }

  const declared = Number(c.req.header('content-length') ?? '0');
  if (declared > MAX_BODY_BYTES) {
    throw badRequest('request body exceeds the 90 MiB limit');
  }

  const encoding = (c.req.header('content-encoding') ?? '').toLowerCase();
  let stream: ReadableStream<Uint8Array> = body;
  if (encoding.includes('gzip')) {
    stream = body.pipeThrough(new DecompressionStream('gzip'));
  } else if (encoding && encoding !== 'identity') {
    throw badRequest(`unsupported content-encoding: ${encoding}`);
  }

  const text = await new Response(stream).text();
  if (text.length > MAX_BODY_BYTES) {
    throw badRequest('request body exceeds the 90 MiB limit');
  }

  try {
    return JSON.parse(text) as T;
  } catch {
    throw badRequest('request body is not valid JSON');
  }
}

export async function readRaw(c: Context<AppEnv>): Promise<{ text: string; bytes: Uint8Array }> {
  const body = c.req.raw.body;
  if (!body) {
    throw badRequest('request body is required');
  }

  const encoding = (c.req.header('content-encoding') ?? '').toLowerCase();
  let stream: ReadableStream<Uint8Array> = body;
  if (encoding.includes('gzip')) {
    stream = body.pipeThrough(new DecompressionStream('gzip'));
  }

  const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  if (bytes.byteLength > MAX_BODY_BYTES) {
    throw badRequest('request body exceeds the 90 MiB limit');
  }

  return { text: new TextDecoder().decode(bytes), bytes };
}
