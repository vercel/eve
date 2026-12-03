/** Access visibility for a stored video object. */
export type VideoStorageVisibility = "public" | "private";

/** Input passed to {@link VideoStorage.put} when persisting a video artifact. */
export interface VideoStoragePutInput {
  /** Relative storage object key without a leading slash or traversal segments. */
  readonly key: string;
  /** Raw video bytes to store. */
  readonly data: Uint8Array;
  /** MIME media type of the video payload, such as `video/mp4`. */
  readonly mediaType: string;
  /** Suggested filename for the stored video artifact. */
  readonly filename: string;
  /** Optional string metadata associated with the stored video. */
  readonly metadata?: Readonly<Record<string, string>>;
  /** Optional retention time in days for backends that support automatic expiration. */
  readonly ttlDays?: number;
  /** Optional Cache-Control max-age duration in seconds overriding the adapter default for this write. */
  readonly cacheControlMaxAge?: number;
  /** Optional flag overriding whether the backend appends a random suffix to this object key. */
  readonly addRandomSuffix?: boolean;
  /** Signal used to cancel the storage write. */
  readonly signal: AbortSignal;
}

/** Location and metadata returned after storing a video artifact. */
export interface StoredVideo {
  /** Canonical key identifying the stored video in the backing storage. */
  readonly key: string;
  /** Public or authenticated URL for accessing the stored video, when available. */
  readonly url?: string;
  /** Direct download URL for the stored video, when provided by the backend. */
  readonly downloadUrl?: string;
  /** Local filesystem path to the stored video, when persisted on disk. */
  readonly path?: string;
  /** MIME media type of the stored video. */
  readonly mediaType: string;
  /** Size of the stored video in bytes. */
  readonly bytes: number;
  /** Access visibility of the stored video, when applicable. */
  readonly visibility?: VideoStorageVisibility;
  /** ISO 8601 timestamp indicating when the stored video expires, when set. */
  readonly expiresAt?: string;
  /** Optional human-readable slug or label for the stored video. */
  readonly name?: string;
  /** Video frame width in pixels, when known. */
  readonly width?: number;
  /** Video frame height in pixels, when known. */
  readonly height?: number;
  /** Video duration in seconds, when known. */
  readonly durationSeconds?: number;
}

/** Input passed to {@link VideoStorage.get} when reading a stored video. */
export interface VideoStorageGetInput {
  /** Storage key of the video to retrieve. */
  readonly key: string;
  /** Optional hint to bypass backend CDN caching when reading mutable objects. */
  readonly useCache?: boolean;
  /** Signal used to cancel the storage read. */
  readonly signal: AbortSignal;
}

/** Binary payload and metadata returned by {@link VideoStorage.get}. */
export interface StoredVideoContent {
  /** Storage key of the retrieved video. */
  readonly key: string;
  /** Raw bytes of the retrieved video. */
  readonly data: Uint8Array;
  /** MIME media type of the retrieved video. */
  readonly mediaType: string;
  /** Size of the retrieved video in bytes. */
  readonly bytes: number;
}

/** Input passed to {@link VideoStorage.delete} when removing a stored video. */
export interface VideoStorageDeleteInput {
  /** Storage key of the video to delete. */
  readonly key: string;
  /** Signal used to cancel the storage delete. */
  readonly signal: AbortSignal;
}

/** Input passed to {@link VideoStorage.getSignedUrl} when minting a temporary fetchable URL for a stored video. */
export interface VideoStorageGetSignedUrlInput {
  /** Storage key of the video to sign. */
  readonly key: string;
  /** Lifetime in seconds for the signed URL. Defaults to `900` (15 minutes). */
  readonly expiresInSeconds?: number;
  /** Signal used to cancel signing. */
  readonly signal: AbortSignal;
}

/** Input passed to {@link VideoStorage.list} when enumerating stored objects. */
export interface VideoStorageListInput {
  /** Optional relative key prefix used to filter listed objects. */
  readonly prefix?: string;
  /** Maximum number of entries to return in a single page. */
  readonly limit?: number;
  /** Opaque pagination cursor returned by a previous {@link VideoStorage.list} call. */
  readonly cursor?: string;
  /** Signal used to cancel the storage listing. */
  readonly signal: AbortSignal;
}

/** Summary metadata for a single stored object returned by {@link VideoStorage.list}. */
export interface VideoStorageListEntry {
  /** Canonical logical key identifying the stored object. */
  readonly key: string;
  /** Public or accessible URL for the stored object, when available. */
  readonly url?: string;
  /** Size of the stored object in bytes, when known. */
  readonly bytes?: number;
  /** ISO 8601 timestamp indicating when the object was uploaded or last modified, when known. */
  readonly uploadedAt?: string;
}

/** Paginated listing result returned by {@link VideoStorage.list}. */
export interface VideoStorageListResult {
  /** Listed storage entries for the current page. */
  readonly entries: readonly VideoStorageListEntry[];
  /** Opaque cursor to pass to the next {@link VideoStorage.list} call when `hasMore` is `true`. */
  readonly cursor?: string;
  /** Whether additional entries remain after this page. */
  readonly hasMore: boolean;
}

/** Provider-agnostic storage contract for persisting generated videos. */
export interface VideoStorage {
  /** Stores video bytes and returns metadata describing where the artifact lives. */
  readonly put: (input: VideoStoragePutInput) => Promise<StoredVideo>;
  /** Reads stored video bytes by key, returning `null` when the object does not exist. */
  readonly get?: (input: VideoStorageGetInput) => Promise<StoredVideoContent | null>;
  /** Mints a time-limited HTTPS URL for reading a stored object, enabling staging and edits on private storage. */
  readonly getSignedUrl?: (input: VideoStorageGetSignedUrlInput) => Promise<string | null>;
  /** Deletes a stored video by key if it exists. */
  readonly delete?: (input: VideoStorageDeleteInput) => Promise<void>;
  /** Lists stored objects matching an optional prefix with cursor pagination. */
  readonly list?: (input: VideoStorageListInput) => Promise<VideoStorageListResult>;
}
