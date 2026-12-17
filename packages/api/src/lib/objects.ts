import type { Env } from '../env';
import type { UntypedDeployment } from '../types';
import { bufferSource } from './bytes';
import { badRequest } from './errors';

export interface StoredObject {
  bytes: Uint8Array;
  sha256: string;
  size: number;
}

export function stagingKey(updateId: string): string {
  return `staging/v1/${updateId}.json`;
}

export function versionKey(org: string, project: string, stack: string, version: number): string {
  return `versions/v1/${org}/${project}/${stack}/${version}.json`;
}

export function eventsPrefix(
  org: string,
  project: string,
  stack: string,
  updateId: string,
): string {
  return `events/v1/${org}/${project}/${stack}/${updateId}/`;
}

export function eventsKey(
  org: string,
  project: string,
  stack: string,
  updateId: string,
  suffix: string,
): string {
  return `${eventsPrefix(org, project, stack, updateId)}${suffix}.json`;
}

export async function digest(bytes: Uint8Array): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bufferSource(bytes)));
  return [...hash].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function putDeployment(
  bucket: R2Bucket,
  key: string,
  bytes: Uint8Array,
): Promise<StoredObject> {
  const sha256 = await digest(bytes);
  await bucket.put(key, bytes, {
    httpMetadata: { contentType: 'application/json' },
    customMetadata: { sha256 },
  });
  return { bytes, sha256, size: bytes.byteLength };
}

export async function readDeployment(bucket: R2Bucket, key: string): Promise<StoredObject | null> {
  const object = await bucket.get(key);
  if (!object) {
    return null;
  }
  const bytes = new Uint8Array(await object.arrayBuffer());
  return {
    bytes,
    sha256: object.customMetadata?.sha256 ?? (await digest(bytes)),
    size: bytes.byteLength,
  };
}

export async function copyDeployment(
  bucket: R2Bucket,
  from: string,
  to: string,
): Promise<StoredObject> {
  const existing = await readDeployment(bucket, from);
  if (!existing) {
    throw badRequest('no checkpoint has been uploaded for this update');
  }
  await bucket.put(to, existing.bytes, {
    httpMetadata: { contentType: 'application/json' },
    customMetadata: { sha256: existing.sha256 },
  });
  return existing;
}

export async function deleteObject(bucket: R2Bucket, key: string): Promise<void> {
  await bucket.delete(key);
}

/**
 * A valid empty snapshot. Supplying one avoids the CLI treating a new stack's
 * missing checkpoint as an error.
 */
export function emptyDeployment(
  origin: string,
  org: string,
  project: string,
  stack: string,
): UntypedDeployment {
  // The integrity check compares manifest.magic with sha256(manifest.version).
  // Both empty is the canonical "no engine version yet" form.
  return {
    version: 3,
    deployment: {
      manifest: {
        time: new Date().toISOString(),
        magic: '',
        version: '',
      },
      secrets_providers: {
        type: 'service',
        state: { url: origin, owner: org, project, stack },
      },
      resources: [],
    },
  };
}

export async function putJson(bucket: R2Bucket, key: string, value: unknown): Promise<void> {
  await bucket.put(key, JSON.stringify(value), {
    httpMetadata: { contentType: 'application/json' },
  });
}

export async function readJsonObject<T>(bucket: R2Bucket, key: string): Promise<T | null> {
  const object = await bucket.get(key);
  if (!object) {
    return null;
  }
  return (await object.json()) as T;
}

export async function deletePrefix(bucket: R2Bucket, prefix: string): Promise<void> {
  let cursor: string | undefined;
  do {
    const listed = await bucket.list({ prefix, cursor });
    const keys = listed.objects.map((o) => o.key);
    if (keys.length > 0) {
      await bucket.delete(keys);
    }
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);
}

export type { Env };
