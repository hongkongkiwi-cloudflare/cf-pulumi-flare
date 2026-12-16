/** Copies a typed array into a fresh ArrayBuffer accepted by WebCrypto. */
export function bufferSource(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}
