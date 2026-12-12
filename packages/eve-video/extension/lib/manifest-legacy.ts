import { createHash } from "node:crypto";

import { mediaKind, mediaTypeForPath } from "./media.ts";
import type { VideoStorage } from "./storage/types.ts";
import type { SessionMediaAsset, SessionMediaAssetKind } from "./types.ts";

const LEGACY_PREFIX_BY_KIND: Record<SessionMediaAssetKind, string> = {
  video: "take",
  keyframe: "kf",
  published: "cut",
};

const LEGACY_ID_HASH_LENGTH = 8;
const LEGACY_ASSET_ID_RE = /^(take|kf|cut)-legacy-([a-f0-9]{8})$/i;

export const legacySessionManifestKey = (videoPrefix: string): string =>
  `${videoPrefix}/manifest.json`;

export const legacySessionManifestEntriesPrefix = (videoPrefix: string): string =>
  `${videoPrefix}/manifest/`;

export const isLegacySynthesizedAssetId = (id: string): boolean => LEGACY_ASSET_ID_RE.test(id);

export const formatLegacyAssetId = (kind: SessionMediaAssetKind, storageKey: string): string => {
  const digest = createHash("sha256")
    .update(`eve-video-legacy-asset:v1:${storageKey}`)
    .digest("hex")
    .slice(0, LEGACY_ID_HASH_LENGTH);
  return `${LEGACY_PREFIX_BY_KIND[kind]}-legacy-${digest}`;
};

export async function readLegacyStorageManifest<T>(
  storage: VideoStorage,
  videoPrefix: string,
  signal: AbortSignal,
  decode: (data: Uint8Array) => T | null,
): Promise<T | null> {
  if (!storage.get) return null;
  const legacy = await storage.get({
    key: legacySessionManifestKey(videoPrefix),
    useCache: false,
    signal,
  });
  return legacy?.data.byteLength ? decode(legacy.data) : null;
}

export async function synthesizeLegacyStorageAssets(
  opts: {
    readonly storage?: VideoStorage;
    readonly videoPrefix: string;
    readonly manifestKey: string;
    readonly entriesPrefix: string;
    readonly maxAssets: number;
  },
  signal: AbortSignal,
): Promise<readonly SessionMediaAsset[]> {
  if (!opts.storage?.list) return [];
  const legacyKey = legacySessionManifestKey(opts.videoPrefix);
  const legacyEntriesPrefix = legacySessionManifestEntriesPrefix(opts.videoPrefix);
  const listed = await opts.storage.list({
    prefix: `${opts.videoPrefix}/`,
    limit: opts.maxAssets + 1,
    signal,
  });
  const synthesized: SessionMediaAsset[] = [];
  for (const entry of listed.entries) {
    if (
      entry.key === opts.manifestKey ||
      entry.key.startsWith(opts.entriesPrefix) ||
      entry.key === legacyKey ||
      entry.key.startsWith(legacyEntriesPrefix)
    ) {
      continue;
    }
    const mediaType = mediaTypeForPath(entry.key) ?? "application/octet-stream";
    const kind: SessionMediaAssetKind =
      entry.key.includes("/keyframes/") || mediaKind(mediaType) === "image"
        ? "keyframe"
        : entry.key.includes("/published/")
          ? "published"
          : "video";
    synthesized.push({
      id: formatLegacyAssetId(kind, entry.key),
      kind,
      createdAt: entry.uploadedAt ?? new Date(0).toISOString(),
      mediaType,
      storageKey: entry.key,
      ...(entry.url !== undefined && { url: entry.url }),
      ...(entry.bytes !== undefined && { bytes: entry.bytes }),
    });
  }
  return synthesized.slice(-opts.maxAssets);
}
