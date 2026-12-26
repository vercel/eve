import type { SessionStorage } from "#hosts/fenced/storage.js";
import { utf8ByteLength } from "#shared/bytes.js";
import type { BlobRef, PlatformBlobStore } from "./blobs.js";
import { sessionIdOfStorageKey } from "./encryption.js";

export const DEFAULT_BLOB_SPILL_THRESHOLD_BYTES = 64 * 1024;
const BLOB_REF_PREFIX = "blobref1:";
const BLOB_KEY_PREFIX = "blob:";
const SPILL_UPLOAD_CONCURRENCY = 16;
const utf8 = new TextEncoder();
const text = new TextDecoder();

export interface BlobSpillStorageOptions {
  readonly thresholdBytes?: number;
  readonly blobKeyPrefix?: string;
}

function parseBlobRef(value: string): BlobRef | undefined {
  if (!value.startsWith(BLOB_REF_PREFIX)) return undefined;
  const parsed: unknown = JSON.parse(value.slice(BLOB_REF_PREFIX.length));
  if (parsed === null || typeof parsed !== "object") {
    throw new Error("Corrupt blobref1 envelope in session storage.");
  }
  const ref = parsed as Record<string, unknown>;
  if (
    typeof ref.id !== "string" ||
    typeof ref.sha256 !== "string" ||
    typeof ref.bytes !== "number"
  ) {
    throw new Error("Corrupt blobref1 reference fields in session storage.");
  }
  return { bytes: ref.bytes, id: ref.id, sha256: ref.sha256 };
}

export function createBlobSpillStorage(
  inner: SessionStorage,
  blobs: PlatformBlobStore,
  options: BlobSpillStorageOptions = {},
): SessionStorage {
  const thresholdBytes = options.thresholdBytes ?? DEFAULT_BLOB_SPILL_THRESHOLD_BYTES;
  const blobKeyPrefix = options.blobKeyPrefix ?? BLOB_KEY_PREFIX;

  const deleteBlobBestEffort = async (key: string, ref: BlobRef): Promise<void> => {
    const sessionId = sessionIdOfStorageKey(key) ?? "global";
    await blobs.delete?.(ref.id, { context: "kv-spill", sessionId }).catch(() => undefined);
  };

  const isInline = (key: string, value: string) =>
    key.startsWith(blobKeyPrefix) ||
    (utf8ByteLength(value) <= thresholdBytes && !value.startsWith(BLOB_REF_PREFIX));

  const prepareWrite = async (
    op: Parameters<NonNullable<SessionStorage["casMany"]>>[0][number],
  ) => {
    const { key, expectedVersion, value } = op;
    let prev: { pointer: string; ref: BlobRef } | undefined;
    if (!key.startsWith(blobKeyPrefix) && expectedVersion !== null) {
      const existing = await inner.get(key);
      if (existing !== undefined && existing.version === expectedVersion) {
        const ref = parseBlobRef(existing.value);
        if (ref !== undefined) prev = { pointer: existing.value, ref };
      }
    }
    if (isInline(key, value)) return { op, prev, ref: undefined };
    const sessionId = sessionIdOfStorageKey(key) ?? "global";
    const ref = await blobs.put(utf8.encode(value), { context: "kv-spill", sessionId });
    return { op: { ...op, value: `${BLOB_REF_PREFIX}${JSON.stringify(ref)}` }, prev, ref };
  };

  type PreparedWrite = Awaited<ReturnType<typeof prepareWrite>>;
  const deleteUnpublished = async ({ op: { key }, ref }: PreparedWrite) => {
    if (ref === undefined) return;
    try {
      const entry = await inner.get(key);
      if (entry === undefined || parseBlobRef(entry.value)?.id !== ref.id) {
        await deleteBlobBestEffort(key, ref);
      }
    } catch {
      return;
    }
  };

  const storage: SessionStorage = {
    async cas(key, expectedVersion, value) {
      const write = await prepareWrite({ key, expectedVersion, value });
      const { ref, prev } = write;
      const result = await inner.cas(key, expectedVersion, write.op.value);
      const orphan = result.ok ? prev?.ref : ref;
      if (orphan !== undefined && (!result.ok || orphan.id !== ref?.id)) {
        await deleteBlobBestEffort(key, orphan);
      }
      return result;
    },
    ...(inner.casMany !== undefined && {
      async casMany(ops) {
        if (
          ops.every(
            ({ key, expectedVersion, value }) => expectedVersion === null && isInline(key, value),
          )
        ) {
          return inner.casMany!(ops);
        }
        const writes: PreparedWrite[] = [];
        for (let start = 0; start < ops.length; start += SPILL_UPLOAD_CONCURRENCY) {
          const preparations = new Map<string, Promise<PreparedWrite>>();
          const settled = await Promise.allSettled(
            ops.slice(start, start + SPILL_UPLOAD_CONCURRENCY).map((op) => {
              const previous = preparations.get(op.key);
              const next =
                previous === undefined ? prepareWrite(op) : previous.then(() => prepareWrite(op));
              preparations.set(op.key, next);
              return next;
            }),
          );
          for (const entry of settled) {
            if (entry.status === "fulfilled") writes.push(entry.value);
          }
          const failure = settled.find((entry) => entry.status === "rejected");
          if (failure !== undefined) {
            await Promise.all(writes.map(deleteUnpublished));
            throw failure.reason;
          }
        }

        let results;
        try {
          results = await inner.casMany!(writes.map(({ op }) => op));
        } catch (error) {
          const uploadedIds = new Set(writes.map(({ ref }) => ref?.id));
          await Promise.allSettled(
            writes.map(async ({ op: { key, expectedVersion }, prev }) => {
              if (prev === undefined || uploadedIds.has(prev.ref.id)) return;
              const entry = await inner.get(key);
              if (entry?.version !== expectedVersion && entry?.value !== prev.pointer) {
                await deleteBlobBestEffort(key, prev.ref);
              }
            }),
          );
          throw error;
        }

        const latest = new Map<string, { version: string; ref: BlobRef | undefined }>();
        const orphans: { key: string; ref: BlobRef }[] = [];
        for (const [
          index,
          {
            op: { key, expectedVersion },
            ref,
            prev,
          },
        ] of writes.entries()) {
          const result = results[index]!;
          let orphan = ref;
          if (result.ok) {
            const previous = latest.get(key);
            orphan =
              previous !== undefined && previous.version === expectedVersion
                ? previous.ref
                : prev?.ref;
            latest.set(key, { version: result.version, ref });
          }
          if (orphan !== undefined) orphans.push({ key, ref: orphan });
        }
        await Promise.all(
          orphans.map(({ key, ref }) =>
            latest.get(key)?.ref?.id === ref.id ? undefined : deleteBlobBestEffort(key, ref),
          ),
        );
        return results;
      },
    }),
    close: inner.close?.bind(inner),
    async delete(key) {
      let ref: BlobRef | undefined;
      if (!key.startsWith(blobKeyPrefix)) {
        const existing = await inner.get(key);
        ref = existing === undefined ? undefined : parseBlobRef(existing.value);
      }
      await inner.delete(key);
      if (ref !== undefined) {
        await deleteBlobBestEffort(key, ref);
      }
    },
    ...(inner.deletePrefix !== undefined && {
      async deletePrefix(prefix: string) {
        const refs: Array<{ readonly key: string; readonly ref: BlobRef }> = [];
        if (!prefix.startsWith(blobKeyPrefix)) {
          const keys = await inner.list(prefix);
          for (const key of keys) {
            if (key.startsWith(blobKeyPrefix)) continue;
            const existing = await inner.get(key);
            const ref = existing === undefined ? undefined : parseBlobRef(existing.value);
            if (ref !== undefined) refs.push({ key, ref });
          }
        }
        await inner.deletePrefix!(prefix);
        for (const entry of refs) {
          await deleteBlobBestEffort(entry.key, entry.ref);
        }
      },
    }),
    async get(key) {
      let entry = await inner.get(key);
      if (entry === undefined || key.startsWith(blobKeyPrefix)) return entry;
      const sessionId = sessionIdOfStorageKey(key) ?? "global";
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const ref = parseBlobRef(entry.value);
        if (ref === undefined) return entry;
        try {
          const bytes = await blobs.get(ref, { context: "kv-spill", sessionId });
          return { value: text.decode(bytes), version: entry.version };
        } catch (error) {
          const latest = await inner.get(key);
          if (latest === undefined) return undefined;
          if (latest.version === entry.version || attempt === 3) throw error;
          entry = latest;
        }
      }
      return entry;
    },
    list: (prefix) => inner.list(prefix),
  };
  return storage;
}
