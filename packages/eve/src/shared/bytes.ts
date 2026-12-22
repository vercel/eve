import { nodeBuffer } from "#shared/node-runtime.js";

const encoder = /*#__PURE__*/ new TextEncoder();

export function utf8ByteLength(value: string): number {
  return nodeBuffer ? nodeBuffer.byteLength(value, "utf8") : encoder.encode(value).byteLength;
}

export function bytesToBase64(bytes: Uint8Array): string {
  if (nodeBuffer) {
    return nodeBuffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  }
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += 0x1000) {
    parts.push(Reflect.apply(String.fromCharCode, null, bytes.subarray(i, i + 0x1000)));
  }
  return btoa(parts.join(""));
}

export function base64ToBytes(base64: string): Uint8Array {
  if (nodeBuffer) return new Uint8Array(nodeBuffer.from(base64, "base64"));
  const digits = base64
    .replace(/=.*$/s, "")
    .replace(/-/g, "+")
    .replace(/_/g, "/")
    .replace(/[^A-Za-z0-9+/]/g, "");
  const whole = digits.length % 4 === 1 ? digits.slice(0, -1) : digits;
  const binary = atob(whole.padEnd(Math.ceil(whole.length / 4) * 4, "="));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function estimateBase64ByteLength(base64: string): number {
  const s = base64.replace(/\s+/g, "");
  return s.length
    ? Math.max(0, Math.floor((s.length * 3) / 4) - (s.endsWith("==") ? 2 : s.endsWith("=") ? 1 : 0))
    : 0;
}
