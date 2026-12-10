import { nodeBuffer } from "#shared/node-runtime.js";

const encoder = new TextEncoder();

export function utf8ByteLength(value: string): number {
  return nodeBuffer ? nodeBuffer.byteLength(value, "utf8") : encoder.encode(value).byteLength;
}

export function bytesToBase64(bytes: Uint8Array): string {
  if (nodeBuffer) {
    return nodeBuffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  }
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

export function base64ToBytes(base64: string): Uint8Array {
  if (nodeBuffer) return new Uint8Array(nodeBuffer.from(base64, "base64"));
  const digits = base64
    .replace(/=.*$/s, "")
    .replace(/-/g, "+")
    .replace(/_/g, "/")
    .replace(/[^A-Za-z0-9+/]/g, "");
  const whole = digits.length % 4 === 1 ? digits.slice(0, -1) : digits;
  return Uint8Array.from(atob(whole.padEnd(Math.ceil(whole.length / 4) * 4, "=")), (char) =>
    char.charCodeAt(0),
  );
}
