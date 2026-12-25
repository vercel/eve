export type { SessionStorage, StoredEntry } from "#hosts/fenced/storage.js";
export type { BlobMeta, BlobRef, PlatformBlobStore } from "#hosts/storage/blobs.js";
export { verifySessionStorage } from "#hosts/storage/verify-session-storage.js";
export {
  indexedDb,
  memory,
  storage as kv,
  type CustomStorageStrategyOptions as KvOptions,
  type MemoryOptions,
  type SessionPubSub,
} from "#hosts/runtime/fenced-strategy.js";
export type {
  IndexedDbStrategyOptions as IndexedDbOptions,
  KvEncryptionConfig,
  SessionStrategy as AgentStorage,
} from "#hosts/runtime/types.js";
