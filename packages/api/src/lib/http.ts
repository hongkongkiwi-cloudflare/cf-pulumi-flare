import type { Context } from 'hono';
import type { AppEnv } from '../env';
import { badRequest, tooLarge } from './errors';
import { maxBodyBytes } from './limits';

async function readLimitedBytes(c: Context<AppEnv>): Promise<Uint8Array> {
  const body = c.req.raw.body;
  if (!body) {
    throw badRequest('request body is required');
  }
  const limit = maxBodyBytes(c.env.MAX_CHECKPOINT_BYTES);

  const declared = Number(c.req.header('content-length') ?? '0');
  if (Number.isFinite(declared) && declared > limit) {
    throw tooLarge(`request body exceeds the ${limit} byte limit`);
  }

  const encoding = (c.req.header('content-encoding') ?? '').toLowerCase();
  let stream: ReadableStream<Uint8Array> = body;
  if (encoding.includes('gzip')) {
    stream = body.pipeThrough(new DecompressionStream('gzip'));
  } else if (encoding && encoding !== 'identity') {
    throw badRequest(`unsupported content-encoding: ${encoding}`);
  }

  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!value) {
        continue;
      }
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel();
        throw tooLarge(`request body exceeds the ${limit} byte limit`);
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof Error && (error as { status?: number }).status === 413) {
      throw error;
    }
    if (error instanceof Error && error.name === 'ApiError') {
      throw error;
    }
    throw badRequest('request body could not be decoded');
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/**
 * Reads a JSON request body, transparently decompressing gzip. The Pulumi CLI
 * gzips checkpoint, event and batch-encrypt payloads.
 */
export async function readJson<T>(c: Context<AppEnv>): Promise<T> {
  const bytes = await readLimitedBytes(c);
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw badRequest('request body is not valid UTF-8');
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw badRequest('request body is not valid JSON');
  }
}

export async function readRaw(c: Context<AppEnv>): Promise<{ text: string; bytes: Uint8Array }> {
  const bytes = await readLimitedBytes(c);
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw badRequest('request body is not valid UTF-8');
  }
  return { text, bytes };
}
