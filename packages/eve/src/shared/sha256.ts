import { bytesToBase64 } from "#shared/bytes.js";
import { nodeBuiltin } from "#shared/node-runtime.js";

const nodeCrypto = nodeBuiltin("node:crypto");

const words = (hex: string) =>
  Uint32Array.from({ length: hex.length / 8 }, (_, i) =>
    Number.parseInt(hex.slice(i * 8, i * 8 + 8), 16),
  );

const K = words(
  "428a2f9871374491b5c0fbcfe9b5dba53956c25b59f111f1923f82a4ab1c5ed5" +
    "d807aa9812835b01243185be550c7dc372be5d7480deb1fe9bdc06a7c19bf174" +
    "e49b69c1efbe47860fc19dc6240ca1cc2de92c6f4a7484aa5cb0a9dc76f988da" +
    "983e5152a831c66db00327c8bf597fc7c6e00bf3d5a7914706ca635114292967" +
    "27b70a852e1b21384d2c6dfc53380d13650a7354766a0abb81c2c92e92722c85" +
    "a2bfe8a1a81a664bc24b8b70c76c51a3d192e819d6990624f40e3585106aa070" +
    "19a4c1161e376c082748774c34b0bcb5391c0cb34ed8aa4a5b9cca4f682e6ff3" +
    "748f82ee78a5636f84c878148cc7020890befffaa4506cebbef9a3f7c67178f2",
);

const INITIAL_HASH = words("6a09e667bb67ae853c6ef372a54ff53a510e527f9b05688c1f83d9ab5be0cd19");

const encoder = new TextEncoder();

type Words = [number, number, number, number, number, number, number, number];

const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

function sha256Bytes(data: Uint8Array): Uint8Array {
  const blocks = new Uint8Array(Math.ceil((data.length + 9) / 64) * 64);
  blocks.set(data);
  blocks[data.length] = 0x80;
  const view = new DataView(blocks.buffer);
  view.setUint32(blocks.length - 8, Math.floor(data.length / 0x20000000));
  view.setUint32(blocks.length - 4, data.length << 3);
  const hash = INITIAL_HASH.slice();
  const w = new Uint32Array(64);
  for (let offset = 0; offset < blocks.length; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4);
    for (let i = 16; i < 64; i++) {
      const x = w[i - 15]!;
      const y = w[i - 2]!;
      const s0 = rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3);
      const s1 = rotr(y, 17) ^ rotr(y, 19) ^ (y >>> 10);
      w[i] = w[i - 16]! + s0 + w[i - 7]! + s1;
    }
    let [a, b, c, d, e, f, g, h] = [...hash] as Words;
    for (let i = 0; i < 64; i++) {
      const t1 =
        h + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K[i]! + w[i]!;
      const t2 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c));
      [h, g, f, e, d, c, b, a] = [g, f, e, (d + t1) | 0, c, b, a, (t1 + t2) | 0];
    }
    const words: Words = [a, b, c, d, e, f, g, h];
    hash.forEach((value, i) => (hash[i] = value + words[i]!));
  }
  const digest = new DataView(new ArrayBuffer(32));
  hash.forEach((value, i) => digest.setUint32(i * 4, value));
  return new Uint8Array(digest.buffer);
}

function sha256(input: string): Uint8Array {
  return sha256Bytes(encoder.encode(input));
}

const bytesToHex = (bytes: Uint8Array) =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

const nodeDigest = (input: string, enc: "hex" | "base64url"): string | undefined =>
  nodeCrypto?.createHash("sha256").update(input).digest(enc);

export function sha256BytesHex(chunks: readonly Uint8Array[]): string {
  if (nodeCrypto !== undefined) {
    const hash = nodeCrypto.createHash("sha256");
    for (const chunk of chunks) hash.update(chunk);
    return hash.digest("hex");
  }
  let total = 0;
  for (const chunk of chunks) total += chunk.byteLength;
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytesToHex(sha256Bytes(combined));
}

export function sha256Hex(input: string): string {
  return nodeDigest(input, "hex") ?? bytesToHex(sha256(input));
}

export async function sha256HexAsync(input: string): Promise<string> {
  if (nodeCrypto !== undefined || input.length < 65_536) return sha256Hex(input);
  const digest = await globalThis.crypto?.subtle?.digest("SHA-256", encoder.encode(input));
  return digest ? bytesToHex(new Uint8Array(digest)) : sha256Hex(input);
}

export function sha256Base64Url(input: string): string {
  return (
    nodeDigest(input, "base64url") ??
    bytesToBase64(sha256(input)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
  );
}
