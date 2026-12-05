import { sha256 } from "#runtime-env/sha256.js";
import { concatBytes, toBase64Url, toHex, utf8Bytes } from "#shared/bytes.js";

const HMAC_BLOCK_SIZE = 64;

export function sha256Hex(data: string | Uint8Array): string {
  return toHex(sha256(data));
}

export function sha256Base64Url(data: string | Uint8Array): string {
  return toBase64Url(sha256(data));
}

export function hmacSha256(key: string | Uint8Array, data: string | Uint8Array): Uint8Array {
  const rawKey = typeof key === "string" ? utf8Bytes(key) : key;
  const sizedKey = rawKey.byteLength > HMAC_BLOCK_SIZE ? sha256(rawKey) : rawKey;
  const paddedKey = new Uint8Array(HMAC_BLOCK_SIZE);
  paddedKey.set(sizedKey);
  const innerPad = new Uint8Array(HMAC_BLOCK_SIZE);
  const outerPad = new Uint8Array(HMAC_BLOCK_SIZE);
  for (let i = 0; i < HMAC_BLOCK_SIZE; i += 1) {
    innerPad[i] = paddedKey[i]! ^ 0x36;
    outerPad[i] = paddedKey[i]! ^ 0x5c;
  }
  const message = typeof data === "string" ? utf8Bytes(data) : data;
  return sha256(concatBytes([outerPad, sha256(concatBytes([innerPad, message]))]));
}

export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i += 1) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}
