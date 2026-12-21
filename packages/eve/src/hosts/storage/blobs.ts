import { base64ToBytes, bytesToBase64 } from "#shared/bytes.js";
import type { SessionStorage } from "#hosts/fenced/storage.js";

const DEFAULT_KV_CHUNK_BYTES = 48 * 1024;
const DEFAULT_KV_PREFIX = "blob:";
const WORLD_BLOB_CHUNK_BYTES = 64 * 1024;
const STREAM_PAGE = 1000;
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** Content-addressed pointer returned by {@link PlatformBlobStore.put}. */
export interface BlobRef {
  readonly id: string;
  readonly sha256: string;
  readonly bytes: number;
}

/** Session and context metadata supplied to {@link PlatformBlobStore} operations. */
export interface BlobMeta {
  readonly runId?: string;
  readonly sessionId: string;
  readonly context: string;
}

export interface BlobCipher {
  seal(bytes: Uint8Array): Promise<Uint8Array>;
  open(bytes: Uint8Array): Promise<Uint8Array>;
}

/** Pluggable binary blob store used for spilling large session payloads and attachments. */
export interface PlatformBlobStore {
  put(bytes: Uint8Array, meta: BlobMeta): Promise<BlobRef>;
  get(ref: BlobRef, meta: BlobMeta): Promise<Uint8Array>;
  delete?(id: string, meta?: BlobMeta): Promise<void>;
}

export interface WorldStreamPort {
  readonly streams: {
    close(runId: string, name: string): Promise<void>;
    getChunks(
      runId: string,
      name: string,
      options: { readonly cursor?: string; readonly limit: number },
    ): Promise<{
      readonly data: readonly { readonly data: Uint8Array }[];
      readonly cursor: string | null;
      readonly hasMore: boolean;
    }>;
    write(runId: string, name: string, chunk: Uint8Array): Promise<void>;
    writeMulti?(runId: string, name: string, chunks: Uint8Array[]): Promise<void>;
  };
}

export interface ChunkedKvBlobStoreOptions {
  readonly prefix?: string;
  readonly chunkBytes?: number;
  readonly cipher?: BlobCipher;
}

interface KvBlobManifest {
  readonly bytes: number;
  readonly chunks: number;
  readonly sha256: string;
}

function ulid(): string {
  const random = crypto.getRandomValues(new Uint8Array(10));
  let time = Date.now();
  let head = "";
  for (let i = 0; i < 10; i += 1) {
    head = CROCKFORD[time % 32]! + head;
    time = Math.floor(time / 32);
  }
  let tail = "";
  let bits = 0;
  let value = 0;
  for (const byte of random) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      tail += CROCKFORD[(value >>> bits) & 31]!;
    }
  }
  return `${head}${tail}`;
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(bytes)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

export async function verifyBlob(
  ref: BlobRef,
  bytes: Uint8Array,
  where: string,
): Promise<Uint8Array> {
  if (bytes.byteLength !== ref.bytes || (await sha256Hex(bytes)) !== ref.sha256) {
    throw new Error(
      `Offloaded payload "${ref.id}" ${where} does not match its sha256 pointer (${bytes.byteLength}/${ref.bytes} bytes); refusing a truncated or tampered blob.`,
    );
  }
  return bytes;
}

export function createChunkedKvBlobStore(
  storage: SessionStorage,
  options: ChunkedKvBlobStoreOptions = {},
): PlatformBlobStore {
  const prefix = options.prefix ?? DEFAULT_KV_PREFIX;
  const chunkBytes = Math.max(1, Math.floor(options.chunkBytes ?? DEFAULT_KV_CHUNK_BYTES));
  const { cipher } = options;

  const manifestKey = (id: string) => `${prefix}${id}`;
  const chunkKey = (id: string, index: number) => `${prefix}${id}/${index}`;

  return {
    async delete(id) {
      if (storage.deletePrefix !== undefined) {
        await storage.deletePrefix(`${prefix}${id}/`);
        await storage.delete(manifestKey(id));
        return;
      }
      const keys = await storage.list(`${prefix}${id}/`);
      await Promise.all([
        ...keys.map((key) => storage.delete(key)),
        storage.delete(manifestKey(id)),
      ]);
    },
    async get(ref, meta) {
      const entry = await storage.get(manifestKey(ref.id));
      if (entry === undefined) {
        throw new Error(
          `Offloaded payload "${ref.id}" for session "${meta.sessionId}" is missing.`,
        );
      }
      const manifest = JSON.parse(entry.value) as KvBlobManifest;
      const parts: Uint8Array[] = [];
      for (let index = 0; index < manifest.chunks; index += 1) {
        const chunk = await storage.get(chunkKey(ref.id, index));
        if (chunk === undefined) {
          throw new Error(
            `Offloaded payload "${ref.id}" for session "${meta.sessionId}" is missing chunk ${index}.`,
          );
        }
        parts.push(base64ToBytes(chunk.value));
      }
      const stored = concatBytes(parts);
      const bytes = cipher === undefined ? stored : await cipher.open(stored);
      return verifyBlob(ref, bytes, `for session "${meta.sessionId}"`);
    },
    async put(bytes) {
      const id = `eve-blob-${ulid().toLowerCase()}`;
      const sha256 = await sha256Hex(bytes);
      const stored = cipher === undefined ? bytes : await cipher.seal(bytes);
      let chunks = 0;
      for (let at = 0; at < stored.byteLength; at += chunkBytes) {
        const slice = stored.subarray(at, at + chunkBytes);
        const result = await storage.cas(chunkKey(id, chunks), null, bytesToBase64(slice));
        if (!result.ok) {
          throw new Error(`Blob chunk collision while writing "${id}/${chunks}".`);
        }
        chunks += 1;
      }
      const manifest: KvBlobManifest = { bytes: bytes.byteLength, chunks, sha256 };
      const saved = await storage.cas(manifestKey(id), null, JSON.stringify(manifest));
      if (!saved.ok) {
        throw new Error(`Blob manifest collision while writing "${id}".`);
      }
      return { bytes: bytes.byteLength, id, sha256 };
    },
  };
}

async function writeChunks(
  world: WorldStreamPort,
  runId: string,
  name: string,
  chunks: Uint8Array[],
): Promise<void> {
  if (world.streams.writeMulti !== undefined) {
    for (let at = 0; at < chunks.length; at += STREAM_PAGE) {
      await world.streams.writeMulti(runId, name, chunks.slice(at, at + STREAM_PAGE));
    }
    return;
  }
  for (const chunk of chunks) await world.streams.write(runId, name, chunk);
}

async function readAll(world: WorldStreamPort, runId: string, name: string): Promise<Uint8Array[]> {
  const out: Uint8Array[] = [];
  let cursor: string | undefined;
  while (true) {
    const page = await world.streams.getChunks(runId, name, { cursor, limit: STREAM_PAGE });
    for (const chunk of page.data) out.push(chunk.data);
    if (!page.hasMore || page.cursor === null) return out;
    cursor = page.cursor;
  }
}

export function worldStreamBlobs(world: WorldStreamPort, cipher?: BlobCipher): PlatformBlobStore {
  const requireRunId = (meta: BlobMeta): string => {
    if (meta.runId === undefined) {
      throw new Error(
        `worldStreamBlobs requires meta.runId for session "${meta.sessionId}" (${meta.context}).`,
      );
    }
    return meta.runId;
  };
  return {
    async get(ref, meta) {
      const runId = requireRunId(meta);
      const stored = concatBytes(await readAll(world, runId, ref.id));
      const bytes = cipher === undefined ? stored : await cipher.open(stored);
      return verifyBlob(ref, bytes, `on run "${runId}"`);
    },
    async put(bytes, meta) {
      const runId = requireRunId(meta);
      const id = `eve-blob-${ulid().toLowerCase()}`;
      const stored = cipher === undefined ? bytes : await cipher.seal(bytes);
      const parts: Uint8Array[] = [];
      for (let at = 0; at < stored.byteLength; at += WORLD_BLOB_CHUNK_BYTES) {
        parts.push(stored.subarray(at, at + WORLD_BLOB_CHUNK_BYTES));
      }
      await writeChunks(world, runId, id, parts);
      await world.streams.close(runId, id);
      return { bytes: bytes.byteLength, id, sha256: await sha256Hex(bytes) };
    },
  };
}
