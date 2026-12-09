import { normalizeStorageKey, normalizeStoragePrefix } from "./key.ts";
import type {
  StoredVideoContent,
  VideoStorage,
  VideoStorageDeleteInput,
  VideoStorageGetInput,
  VideoStorageListEntry,
  VideoStorageListInput,
  VideoStorageListResult,
  VideoStorageVisibility,
} from "./types.ts";

/** Configuration options for {@link inMemory}. */
export interface InMemoryVideoStorageOptions {
  /** Optional base URL prefixed onto stored keys when generating returned URLs. */
  readonly baseUrl?: string;
  /** Visibility reported on stored videos. Defaults to `"public"` when `baseUrl` is set. */
  readonly visibility?: VideoStorageVisibility;
}

/** In-memory {@link VideoStorage} implementation with inspection helpers for tests and ephemeral runs. */
export interface InMemoryVideoStorage extends VideoStorage {
  /** Reads stored video bytes by key, returning `null` when not found. */
  readonly get: (input: VideoStorageGetInput) => Promise<StoredVideoContent | null>;
  /** Removes a stored video by key. */
  readonly delete: (input: VideoStorageDeleteInput) => Promise<void>;
  /** Lists stored objects matching an optional prefix with cursor pagination. */
  readonly list: (input: VideoStorageListInput) => Promise<VideoStorageListResult>;
  /** Returns all currently stored video keys in insertion order. */
  readonly keys: () => readonly string[];
  /** Removes all stored videos from memory. */
  readonly clear: () => void;
}

/** Creates an in-memory video storage adapter suitable for tests and ephemeral agents. */
export function inMemory(options: InMemoryVideoStorageOptions = {}): InMemoryVideoStorage {
  const baseUrl = options.baseUrl?.trim().replace(/\/+$/, "");
  if (options.baseUrl !== undefined && !baseUrl)
    throw new TypeError("In-memory video storage baseUrl cannot be empty.");
  const visibility = options.visibility ?? (baseUrl ? "public" : undefined);
  const entries = new Map<
    string,
    { readonly data: Uint8Array; readonly mediaType: string; readonly uploadedAt: string }
  >();
  return {
    async put({ key: rawKey, data, mediaType, signal }) {
      signal.throwIfAborted();
      const key = normalizeStorageKey(rawKey);
      const copy = Uint8Array.from(data);
      entries.set(key, { data: copy, mediaType, uploadedAt: new Date().toISOString() });
      return {
        key,
        mediaType,
        bytes: copy.byteLength,
        ...(baseUrl && { url: `${baseUrl}/${key}` }),
        ...(visibility && { visibility }),
      };
    },
    async get({ key: rawKey, signal }) {
      signal.throwIfAborted();
      const key = normalizeStorageKey(rawKey);
      const entry = entries.get(key);
      return entry
        ? {
            key,
            data: Uint8Array.from(entry.data),
            mediaType: entry.mediaType,
            bytes: entry.data.byteLength,
          }
        : null;
    },
    async delete({ key, signal }) {
      signal.throwIfAborted();
      entries.delete(normalizeStorageKey(key));
    },
    async list({ prefix, limit, cursor, signal }) {
      signal.throwIfAborted();
      const maxEntries = limit ?? 1000;
      if (!Number.isInteger(maxEntries) || maxEntries <= 0)
        throw new RangeError("limit must be a positive integer.");
      const normPrefix = prefix !== undefined ? normalizeStoragePrefix(prefix) : "";
      const matched = [...entries.entries()]
        .filter(([key]) => !normPrefix || key.startsWith(normPrefix))
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      const afterCursor = cursor ? matched.filter(([key]) => key > cursor) : matched;
      const page = afterCursor.slice(0, maxEntries);
      const hasMore = afterCursor.length > maxEntries;
      const nextCursor = hasMore ? page[page.length - 1]?.[0] : undefined;
      const listed: VideoStorageListEntry[] = page.map(([key, item]) => ({
        key,
        ...(baseUrl && { url: `${baseUrl}/${key}` }),
        bytes: item.data.byteLength,
        uploadedAt: item.uploadedAt,
      }));
      return {
        entries: listed,
        ...(nextCursor !== undefined && { cursor: nextCursor }),
        hasMore,
      };
    },
    keys: () => [...entries.keys()],
    clear: () => entries.clear(),
  };
}
