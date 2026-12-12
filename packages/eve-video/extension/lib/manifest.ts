import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";

import type { SandboxSession } from "eve/sandbox";

import {
  isLegacySynthesizedAssetId,
  readLegacyStorageManifest,
  synthesizeLegacyStorageAssets,
} from "./manifest-legacy.ts";
import { readSandboxBounded } from "./sandbox-io.ts";
import { normalizeStorageKey } from "./storage/key.ts";
import type { VideoStorage } from "./storage/types.ts";
import type { SessionMediaAsset, SessionMediaAssetKind } from "./types.ts";

export const MANIFEST_SANDBOX_PATH = ".eve/video-manifest.json";
export const MAX_MANIFEST_ASSETS = 200;

export type ManifestSandbox = Pick<SandboxSession, "readFile" | "writeBinaryFile"> &
  Partial<Pick<SandboxSession, "spawn">>;

export type SessionManifestProtocol = "append" | "snapshot";

export interface SessionManifestOptions {
  readonly sessionId: string;
  readonly storage?: VideoStorage;
  readonly sandbox?: ManifestSandbox;
  readonly signal?: AbortSignal;
  readonly mirrorToSandbox?: boolean;
}

export interface SessionManifestCounters {
  readonly video: number;
  readonly keyframe: number;
  readonly published: number;
}

export interface SessionManifest {
  readonly version: 1;
  readonly protocol?: SessionManifestProtocol;
  readonly sessionId: string;
  readonly updatedAt: string;
  readonly counters: SessionManifestCounters;
  readonly assets: readonly SessionMediaAsset[];
}

export type SessionMediaAssetInput = Omit<SessionMediaAsset, "id" | "createdAt"> & {
  readonly id?: string;
  readonly createdAt?: string;
};

export interface RecordSessionAssetsOptions {
  readonly strict?: boolean;
}

export interface ListSessionAssetsFilter {
  readonly kind?: SessionMediaAssetKind | "all";
  readonly limit?: number;
}

const PREFIX_BY_KIND: Record<SessionMediaAssetKind, string> = {
  video: "take",
  keyframe: "kf",
  published: "cut",
};
const KIND_BY_PREFIX: Record<string, SessionMediaAssetKind> = {
  take: "video",
  kf: "keyframe",
  cut: "published",
};
const LABEL_RE = /^(take|kf|cut)-(\d+)$/i;
const VALID_KINDS = new Set<string>(["video", "keyframe", "published"]);
const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
const ENVELOPE_MAGIC = Buffer.from("EVM1", "ascii");
const ENVELOPE_IV_BYTES = 12;
const ENVELOPE_TAG_BYTES = 16;
const ENVELOPE_HEADER_BYTES = ENVELOPE_MAGIC.byteLength + ENVELOPE_IV_BYTES + ENVELOPE_TAG_BYTES;
const MAX_LIST_PAGES = 100;
const ENTRY_READ_CONCURRENCY = 16;
const SESSION_WRITE_CHAINS = new Map<string, Promise<unknown>>();

export const sessionVideoPrefix = (sessionId: string): string =>
  `videos/${createHash("sha256").update(sessionId).digest("hex").slice(0, 32)}`;

const sessionManifestDirHash = (sessionId: string): string =>
  createHash("sha256").update(`eve-video-manifest-dir:v1:${sessionId}`).digest("hex").slice(0, 32);

export const sessionManifestKey = (sessionId: string): string =>
  `_manifests/${sessionManifestDirHash(sessionId)}/index.bin`;

export const sessionManifestEntriesPrefix = (sessionId: string): string =>
  `_manifests/${sessionManifestDirHash(sessionId)}/entries/`;

export const normalizeSessionManifestId = (raw: string): string | undefined => {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (LABEL_RE.test(trimmed) || isLegacySynthesizedAssetId(trimmed)) {
    return trimmed.toLowerCase();
  }
  return undefined;
};

const manifestEncryptionKey = (sessionId: string): Buffer =>
  createHash("sha256").update(`eve-video-manifest-key:v1:${sessionId}`).digest();

function encryptManifestBytes(plaintext: Uint8Array, sessionId: string): Uint8Array {
  const iv = randomBytes(ENVELOPE_IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", manifestEncryptionKey(sessionId), iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  const out = Buffer.concat([ENVELOPE_MAGIC, iv, tag, ciphertext]);
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

function hasEnvelopeMagic(raw: Uint8Array): boolean {
  return (
    raw.byteLength >= ENVELOPE_MAGIC.byteLength &&
    raw[0] === ENVELOPE_MAGIC[0] &&
    raw[1] === ENVELOPE_MAGIC[1] &&
    raw[2] === ENVELOPE_MAGIC[2] &&
    raw[3] === ENVELOPE_MAGIC[3]
  );
}

const formatAssetId = (kind: SessionMediaAssetKind, seq: number): string =>
  `${PREFIX_BY_KIND[kind]}-${String(seq).padStart(2, "0")}`;

const emptyManifest = (sessionId: string): SessionManifest => ({
  version: 1,
  sessionId,
  updatedAt: new Date(0).toISOString(),
  counters: { video: 0, keyframe: 0, published: 0 },
  assets: [],
});

const bumpCounterForId = (
  counters: { video: number; keyframe: number; published: number },
  id: string,
): void => {
  const m = LABEL_RE.exec(id);
  if (!m) return;
  const [kind, num] = [KIND_BY_PREFIX[m[1].toLowerCase()], Number(m[2])];
  if (kind && Number.isSafeInteger(num) && num > counters[kind]) counters[kind] = num;
};

const safeOwnedKey = (raw: string, ownPrefix: string): string | undefined => {
  try {
    const key = normalizeStorageKey(raw);
    return key.startsWith(ownPrefix) ? key : undefined;
  } catch {
    return undefined;
  }
};

function normalizeAsset(item: unknown, requireOwnedPrefix?: string): SessionMediaAsset | undefined {
  if (typeof item !== "object" || item === null || Array.isArray(item)) return undefined;
  const r = item as Readonly<Record<string, unknown>>;
  const s = (k: string) => (typeof r[k] === "string" && r[k] ? (r[k] as string) : undefined);
  const n = (k: string) =>
    typeof r[k] === "number" && Number.isFinite(r[k]) ? (r[k] as number) : undefined;
  const [id, kind, createdAt, mediaType] = [
    s("id")?.trim(),
    s("kind"),
    s("createdAt"),
    s("mediaType"),
  ];
  if (!id || !kind || !VALID_KINDS.has(kind) || !createdAt || !mediaType) return undefined;
  const rawKey = s("storageKey");
  const storageKey = rawKey
    ? requireOwnedPrefix
      ? safeOwnedKey(rawKey, requireOwnedPrefix)
      : rawKey
    : undefined;
  return {
    id,
    kind: kind as SessionMediaAssetKind,
    createdAt,
    mediaType,
    ...(n("bytes") !== undefined && { bytes: n("bytes") }),
    ...(storageKey && { storageKey }),
    ...(!requireOwnedPrefix && s("url") && { url: s("url") }),
    ...(!requireOwnedPrefix && s("downloadUrl") && { downloadUrl: s("downloadUrl") }),
    ...(s("path") && { path: s("path") }),
    ...(s("name") && { name: s("name") }),
    ...(s("title") && { title: s("title") }),
    ...(s("prompt") && { prompt: s("prompt") }),
    ...(s("model") && { model: s("model") }),
    ...(s("jobId") && { jobId: s("jobId") }),
    ...(n("width") !== undefined && { width: n("width") }),
    ...(n("height") !== undefined && { height: n("height") }),
    ...(n("durationSeconds") !== undefined && { durationSeconds: n("durationSeconds") }),
    ...(typeof r.hasAudio === "boolean" && { hasAudio: r.hasAudio }),
    ...(n("seed") !== undefined && { seed: n("seed") }),
    ...((r.visibility === "public" || r.visibility === "private") && { visibility: r.visibility }),
    ...(s("expiresAt") && { expiresAt: s("expiresAt") }),
    ...(s("sourceId") && { sourceId: s("sourceId") }),
  };
}

function parseManifestBytes(
  raw: Uint8Array,
  expectedSessionId: string,
  fromSandbox: boolean,
): SessionManifest | null {
  try {
    if (raw.byteLength > MAX_MANIFEST_BYTES) return null;
    const parsed: unknown = JSON.parse(new TextDecoder("utf-8").decode(raw));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const rec = parsed as Readonly<Record<string, unknown>>;
    if (rec.version !== 1 || !Array.isArray(rec.assets) || rec.sessionId !== expectedSessionId) {
      return null;
    }
    const protocol: SessionManifestProtocol | undefined =
      rec.protocol === "append" || rec.protocol === "snapshot" ? rec.protocol : undefined;
    const ownPrefix = fromSandbox ? `${sessionVideoPrefix(expectedSessionId)}/` : undefined;
    const assets = rec.assets
      .map((item) => normalizeAsset(item, ownPrefix))
      .filter((a): a is SessionMediaAsset => a !== undefined);
    const rc =
      typeof rec.counters === "object" && rec.counters !== null && !Array.isArray(rec.counters)
        ? (rec.counters as Readonly<Record<string, unknown>>)
        : undefined;
    const cnt = (k: string) =>
      typeof rc?.[k] === "number" && Number.isInteger(rc[k]) && (rc[k] as number) >= 0
        ? (rc[k] as number)
        : 0;
    const counters = {
      video: cnt("video"),
      keyframe: cnt("keyframe"),
      published: cnt("published"),
    };
    for (const a of assets) bumpCounterForId(counters, a.id);
    return {
      version: 1,
      ...(protocol !== undefined && { protocol }),
      sessionId: expectedSessionId,
      updatedAt:
        typeof rec.updatedAt === "string" && rec.updatedAt
          ? rec.updatedAt
          : new Date(0).toISOString(),
      counters,
      assets: assets.slice(-MAX_MANIFEST_ASSETS),
    };
  } catch {
    return null;
  }
}

function decodeManifestBytes(
  raw: Uint8Array,
  expectedSessionId: string,
  fromSandbox: boolean,
): SessionManifest | null {
  if (hasEnvelopeMagic(raw)) {
    if (
      raw.byteLength < ENVELOPE_HEADER_BYTES ||
      raw.byteLength > MAX_MANIFEST_BYTES + ENVELOPE_HEADER_BYTES
    ) {
      return null;
    }
    try {
      const ivStart = ENVELOPE_MAGIC.byteLength;
      const tagStart = ivStart + ENVELOPE_IV_BYTES;
      const iv = raw.subarray(ivStart, tagStart);
      const tag = raw.subarray(tagStart, ENVELOPE_HEADER_BYTES);
      const ciphertext = raw.subarray(ENVELOPE_HEADER_BYTES);
      const decipher = createDecipheriv(
        "aes-256-gcm",
        manifestEncryptionKey(expectedSessionId),
        iv,
      );
      decipher.setAuthTag(tag);
      const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
      return parseManifestBytes(
        new Uint8Array(decrypted.buffer, decrypted.byteOffset, decrypted.byteLength),
        expectedSessionId,
        fromSandbox,
      );
    } catch {
      return null;
    }
  }
  return parseManifestBytes(raw, expectedSessionId, fromSandbox);
}

const resolveSignal = (signal: AbortSignal | undefined): AbortSignal =>
  signal ?? AbortSignal.timeout(15_000);

async function tryReadManifest(
  read: () => PromiseLike<Uint8Array | null | undefined>,
  sessionId: string,
  fromSandbox: boolean,
  signal: AbortSignal,
): Promise<SessionManifest | null> {
  try {
    const data = await read();
    return data?.byteLength ? decodeManifestBytes(data, sessionId, fromSandbox) : null;
  } catch {
    if (signal.aborted) throw signal.reason;
    return null;
  }
}

async function readSandboxManifest(
  sandbox: ManifestSandbox,
  sessionId: string,
  signal: AbortSignal,
): Promise<SessionManifest | null> {
  return tryReadManifest(
    () => readSandboxBounded(sandbox, MANIFEST_SANDBOX_PATH, MAX_MANIFEST_BYTES, signal),
    sessionId,
    true,
    signal,
  );
}

async function listManifestEntryKeys(
  storage: VideoStorage,
  sessionId: string,
  signal: AbortSignal,
): Promise<readonly string[]> {
  if (!storage.list) return [];
  const prefix = sessionManifestEntriesPrefix(sessionId);
  const keys: string[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
    const res = await storage.list({ prefix, limit: 100, cursor, signal });
    for (const entry of res.entries) {
      if (
        entry.key.startsWith(prefix) &&
        (entry.key.endsWith(".bin") || entry.key.endsWith(".json"))
      ) {
        keys.push(entry.key);
      }
    }
    if (!res.hasMore || !res.cursor) break;
    cursor = res.cursor;
  }
  keys.sort();
  return keys;
}

function mergeManifests(
  sessionId: string,
  parts: readonly SessionManifest[],
): SessionManifest | null {
  if (!parts.length) return null;
  const counters = { video: 0, keyframe: 0, published: 0 };
  const combined: SessionMediaAsset[] = [];
  let updatedAt = new Date(0).toISOString();
  for (const part of parts) {
    if (part.updatedAt > updatedAt) updatedAt = part.updatedAt;
    counters.video = Math.max(counters.video, part.counters.video);
    counters.keyframe = Math.max(counters.keyframe, part.counters.keyframe);
    counters.published = Math.max(counters.published, part.counters.published);
    for (const asset of part.assets) {
      bumpCounterForId(counters, asset.id);
      const idx = combined.findIndex(
        (a) =>
          a.id.toLowerCase() === asset.id.toLowerCase() &&
          (!a.storageKey || !asset.storageKey || a.storageKey === asset.storageKey),
      );
      if (idx >= 0) combined[idx] = asset;
      else combined.push(asset);
    }
  }
  return {
    version: 1,
    protocol: "append",
    sessionId,
    updatedAt,
    counters,
    assets: combined.slice(-MAX_MANIFEST_ASSETS),
  };
}

async function loadImmutableManifestEntries(
  storage: VideoStorage,
  sessionId: string,
  signal: AbortSignal,
): Promise<SessionManifest | null> {
  if (!storage.list || !storage.get) return null;
  let allKeys: readonly string[];
  try {
    allKeys = await listManifestEntryKeys(storage, sessionId, signal);
  } catch {
    if (signal.aborted) throw signal.reason;
    return null;
  }
  if (!allKeys.length) return null;
  const keys = allKeys.length > MAX_MANIFEST_ASSETS ? allKeys.slice(-MAX_MANIFEST_ASSETS) : allKeys;
  const parsed: SessionManifest[] = [];
  for (let i = 0; i < keys.length; i += ENTRY_READ_CONCURRENCY) {
    const batch = keys.slice(i, i + ENTRY_READ_CONCURRENCY);
    const results = await Promise.all(
      batch.map((key) =>
        tryReadManifest(
          async () => (await storage.get!({ key, signal }))?.data,
          sessionId,
          false,
          signal,
        ),
      ),
    );
    for (const item of results) if (item) parsed.push(item);
  }
  return mergeManifests(sessionId, parsed);
}

interface StorageManifestLoad {
  readonly manifest: SessionManifest | null;
  readonly pinnedProtocol?: SessionManifestProtocol;
}

async function loadStorageManifest(
  storage: VideoStorage,
  sessionId: string,
  signal: AbortSignal,
  propagateReadError: boolean,
): Promise<StorageManifestLoad> {
  if (!storage.get) return { manifest: null };
  let snapshot: SessionManifest | null = null;
  try {
    const raw = await storage.get({
      key: sessionManifestKey(sessionId),
      useCache: false,
      signal,
    });
    if (raw?.data.byteLength) {
      snapshot = decodeManifestBytes(raw.data, sessionId, false);
    }
  } catch (error) {
    if (propagateReadError || signal.aborted) throw error;
    snapshot = null;
  }

  if (snapshot) {
    if (snapshot.protocol === "append") {
      const appended = await loadImmutableManifestEntries(storage, sessionId, signal);
      return { manifest: appended, pinnedProtocol: "append" };
    }
    if (snapshot.protocol === undefined) {
      const appended = await loadImmutableManifestEntries(storage, sessionId, signal);
      if (appended) {
        return {
          manifest: mergeManifests(sessionId, [snapshot, appended]),
          pinnedProtocol: "append",
        };
      }
    }
    return {
      manifest: { ...snapshot, protocol: "snapshot" },
      pinnedProtocol: "snapshot",
    };
  }

  const immutable = await loadImmutableManifestEntries(storage, sessionId, signal);
  if (immutable) {
    return {
      manifest: { ...immutable, protocol: "append" },
      pinnedProtocol: "append",
    };
  }

  try {
    const legacy = await readLegacyStorageManifest(
      storage,
      sessionVideoPrefix(sessionId),
      signal,
      (data) => decodeManifestBytes(data, sessionId, false),
    );
    if (legacy) {
      return { manifest: legacy };
    }
  } catch (error) {
    if (propagateReadError || signal.aborted) throw error;
  }

  return { manifest: null };
}

export async function loadSessionManifest(
  opts: SessionManifestOptions,
): Promise<SessionManifest | null> {
  const signal = resolveSignal(opts.signal);
  if (opts.storage?.get) {
    const { manifest } = await loadStorageManifest(opts.storage, opts.sessionId, signal, false);
    if (manifest) return manifest;
  }
  if (opts.sandbox) {
    return readSandboxManifest(opts.sandbox, opts.sessionId, signal);
  }
  return null;
}

export async function recordSessionAssets(
  opts: SessionManifestOptions,
  assets: readonly SessionMediaAssetInput[],
  options?: RecordSessionAssetsOptions,
): Promise<readonly SessionMediaAsset[]> {
  if (!assets.length) return [];
  const prev = SESSION_WRITE_CHAINS.get(opts.sessionId) ?? Promise.resolve();
  const run = prev.catch(() => undefined).then(() => writeSessionAssets(opts, assets, options));
  SESSION_WRITE_CHAINS.set(opts.sessionId, run);
  try {
    return await run;
  } finally {
    if (SESSION_WRITE_CHAINS.get(opts.sessionId) === run) {
      SESSION_WRITE_CHAINS.delete(opts.sessionId);
    }
  }
}

async function writeSessionAssets(
  opts: SessionManifestOptions,
  assets: readonly SessionMediaAssetInput[],
  options?: RecordSessionAssetsOptions,
): Promise<readonly SessionMediaAsset[]> {
  const strict = Boolean(options?.strict);
  const signal = resolveSignal(opts.signal);
  const hasRW = Boolean(opts.storage?.put && opts.storage?.get);

  let loaded: SessionManifest | null = null;
  let pinnedProtocol: SessionManifestProtocol | undefined;
  let skipStorageOverwrite = false;

  if (hasRW && opts.storage) {
    try {
      const storageState = await loadStorageManifest(opts.storage, opts.sessionId, signal, true);
      loaded = storageState.manifest;
      pinnedProtocol = storageState.pinnedProtocol;
    } catch (error) {
      if (strict || signal.aborted) throw error;
      skipStorageOverwrite = true;
    }
    if (!loaded && !skipStorageOverwrite && opts.sandbox) {
      loaded = await readSandboxManifest(opts.sandbox, opts.sessionId, signal);
    }
  } else if (opts.sandbox) {
    try {
      loaded = await readSandboxManifest(opts.sandbox, opts.sessionId, signal);
    } catch (error) {
      if (strict || signal.aborted) throw error;
    }
  }

  const base = loaded ?? emptyManifest(opts.sessionId);
  const counters = { ...base.counters };
  const now = new Date().toISOString();
  const recorded: SessionMediaAsset[] = assets.map((item) => {
    const explicitId = item.id?.trim();
    const id = explicitId
      ? (bumpCounterForId(counters, explicitId), explicitId)
      : formatAssetId(item.kind, (counters[item.kind] += 1));
    return { ...item, id, createdAt: item.createdAt ?? now };
  });

  const combined = [...base.assets];
  for (const asset of recorded) {
    const idx = combined.findIndex((a) => a.id.toLowerCase() === asset.id.toLowerCase());
    if (idx >= 0) combined[idx] = asset;
    else combined.push(asset);
  }

  const targetProtocol: SessionManifestProtocol =
    pinnedProtocol ?? (opts.storage?.list ? "append" : "snapshot");

  const combinedAssets = combined.slice(-MAX_MANIFEST_ASSETS);
  const sandboxEncoded = new TextEncoder().encode(
    JSON.stringify(
      {
        version: 1,
        sessionId: opts.sessionId,
        updatedAt: now,
        counters,
        assets: combinedAssets,
      } satisfies SessionManifest,
      null,
      2,
    ),
  );
  const runWrite = async (fn: () => PromiseLike<unknown>) => {
    try {
      await fn();
      return true;
    } catch (error) {
      if (strict) throw error;
      return false;
    }
  };
  if (hasRW && opts.storage && !skipStorageOverwrite) {
    if (targetProtocol === "append" && opts.storage.list) {
      const existingKeys = await listManifestEntryKeys(opts.storage, opts.sessionId, signal).catch(
        () => [] as readonly string[],
      );
      const entryAssets =
        existingKeys.length === 0 && base.assets.length > 0 ? combinedAssets : recorded;
      const entryPlaintext = new TextEncoder().encode(
        JSON.stringify({
          version: 1,
          protocol: "append",
          sessionId: opts.sessionId,
          updatedAt: now,
          counters,
          assets: entryAssets,
        } satisfies SessionManifest),
      );
      const entryBytes = encryptManifestBytes(entryPlaintext, opts.sessionId);
      const seq = counters.video + counters.keyframe + counters.published;
      const entryName = `${String(Date.now()).padStart(16, "0")}-${String(seq).padStart(6, "0")}-${randomUUID().replaceAll("-", "")}.bin`;
      const wrote = await runWrite(() =>
        opts.storage!.put({
          key: `${sessionManifestEntriesPrefix(opts.sessionId)}${entryName}`,
          data: entryBytes,
          mediaType: "application/octet-stream",
          filename: entryName,
          addRandomSuffix: false,
          signal,
        }),
      );
      if (wrote && existingKeys.length >= MAX_MANIFEST_ASSETS && opts.storage.delete) {
        const excess = existingKeys.slice(0, existingKeys.length + 1 - MAX_MANIFEST_ASSETS);
        for (let i = 0; i < excess.length; i += ENTRY_READ_CONCURRENCY) {
          await Promise.allSettled(
            excess
              .slice(i, i + ENTRY_READ_CONCURRENCY)
              .map((key) => opts.storage!.delete!({ key, signal })),
          );
        }
      }
    } else if (targetProtocol === "snapshot") {
      const snapshotEncoded = new TextEncoder().encode(
        JSON.stringify(
          {
            version: 1,
            protocol: "snapshot",
            sessionId: opts.sessionId,
            updatedAt: now,
            counters,
            assets: combinedAssets,
          } satisfies SessionManifest,
          null,
          2,
        ),
      );
      const encryptedSnapshot = encryptManifestBytes(snapshotEncoded, opts.sessionId);
      await runWrite(() =>
        opts.storage!.put({
          key: sessionManifestKey(opts.sessionId),
          data: encryptedSnapshot,
          mediaType: "application/octet-stream",
          filename: "index.bin",
          addRandomSuffix: false,
          cacheControlMaxAge: 0,
          signal,
        }),
      );
    }
  }
  if (opts.sandbox && (!hasRW || (opts.mirrorToSandbox && !skipStorageOverwrite))) {
    await runWrite(() =>
      opts.sandbox!.writeBinaryFile({
        path: MANIFEST_SANDBOX_PATH,
        content: sandboxEncoded,
        signal,
      }),
    );
  }
  return recorded;
}

export const recordSessionAssetsBestEffort = (
  opts: SessionManifestOptions,
  assets: readonly SessionMediaAssetInput[],
): Promise<readonly SessionMediaAsset[]> => recordSessionAssets(opts, assets, { strict: false });

function loadSynthesizedLegacyAssets(
  opts: SessionManifestOptions,
  signal: AbortSignal,
): Promise<readonly SessionMediaAsset[]> {
  return synthesizeLegacyStorageAssets(
    {
      storage: opts.storage,
      videoPrefix: sessionVideoPrefix(opts.sessionId),
      manifestKey: sessionManifestKey(opts.sessionId),
      entriesPrefix: sessionManifestEntriesPrefix(opts.sessionId),
      maxAssets: MAX_MANIFEST_ASSETS,
    },
    signal,
  );
}

export async function findManifestAsset(
  opts: SessionManifestOptions,
  keyOrId: string,
): Promise<SessionMediaAsset | undefined> {
  const needle = keyOrId.trim();
  if (!needle) return undefined;
  const signal = resolveSignal(opts.signal);
  const manifest = await loadSessionManifest({ ...opts, signal });
  const assets = manifest
    ? manifest.assets
    : isLegacySynthesizedAssetId(needle)
      ? await loadSynthesizedLegacyAssets(opts, signal).catch((error) => {
          if (signal.aborted) throw error;
          return [] as readonly SessionMediaAsset[];
        })
      : [];
  if (!assets.length) return undefined;
  const lower = needle.toLowerCase();
  const findLast = (pred: (a: SessionMediaAsset) => boolean) => {
    for (let i = assets.length - 1; i >= 0; i -= 1) if (pred(assets[i])) return assets[i];
    return undefined;
  };
  return (
    findLast((a) => a.id.toLowerCase() === lower) ??
    findLast((a) => a.storageKey === needle) ??
    findLast((a) => a.path === needle)
  );
}

export async function listSessionAssets(
  opts: SessionManifestOptions,
  filter?: ListSessionAssetsFilter,
): Promise<readonly SessionMediaAsset[]> {
  const signal = resolveSignal(opts.signal);
  const manifest = await loadSessionManifest({ ...opts, signal });
  const assets = manifest ? manifest.assets : await loadSynthesizedLegacyAssets(opts, signal);

  const kind = filter?.kind;
  const filtered = kind && kind !== "all" ? assets.filter((a) => a.kind === kind) : assets;
  const limit = filter?.limit;
  return limit !== undefined && Number.isInteger(limit) && limit > 0 && filtered.length > limit
    ? filtered.slice(-limit)
    : filtered;
}
