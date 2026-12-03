import { randomUUID } from "node:crypto";

import type { SandboxSession } from "eve/sandbox";
import {
  toolOutput,
  toolOutputPart,
  type ToolModelOutput,
  type ToolModelOutputContext,
  type ToolModelOutputPart,
} from "eve/tools";

import { findManifestAsset, sessionVideoPrefix } from "./manifest.ts";
import * as media from "./media.ts";
import type { ImageDimensions } from "./probe.ts";
import { resolveConfiguredStorage } from "./storage/default.ts";
import { normalizeStorageKey } from "./storage/key.ts";
import type { StoredVideo, VideoStorage } from "./storage/types.ts";
import type * as t from "./types.ts";

export const MAX_MODEL_OUTPUT_IMAGE_BYTES = 3 * 1024 * 1024;
export const MAX_MODEL_OUTPUT_TOTAL_IMAGE_BYTES = 10 * 1024 * 1024;

const WARN_PREFIX: Record<string, string> = {
  unsupported: "Unsupported",
  compatibility: "Compatibility",
  deprecated: "Deprecated",
};
const SENSITIVE_META_KEY_RE =
  /(?:secret|token|password|passwd|passphrase|hmac|api[-_]?key|access[-_]?key|signing[-_]?key|encryption[-_]?key|auth(?:orization)?|bearer|jwt|credential|signature|cookie|private[-_]?key|webhook[-_]?url|(?:pre)?signed[-_]?url|upload[-_]?url|protection[-_]?bypass)/i;
const SENSITIVE_META_VAL_RE = /^(?:bearer\s+\S+|https?:\/\/[^/\s]+:[^/\s]*@)/i;
const HEIF_TYPES = new Set(["image/heic", "image/heif", "image/avif"]);

export const uid = (prefix: string, len = 16): string =>
  `${prefix}_${randomUUID().replaceAll("-", "").slice(0, len)}`;

export const day = (): string => new Date().toISOString().slice(0, 10);

export const pos = (v: number, label: string, int = false): number => {
  if (!Number.isFinite(v) || v <= 0 || (int && !Number.isInteger(v))) {
    throw new Error(`Invalid ${label}: ${v}.`);
  }
  return v;
};

export const readStr = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() ? v.trim() : undefined;

export const asRecord = (v: unknown): Readonly<Record<string, unknown>> | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Readonly<Record<string, unknown>>)
    : undefined;

export const pathBasename = (p: string | undefined): string | undefined => {
  const tr = p?.trim();
  if (!tr) return undefined;
  return tr.slice(Math.max(tr.lastIndexOf("/"), tr.lastIndexOf("\\")) + 1) || undefined;
};

export const tryKey = (raw: string): string | undefined => {
  try {
    return normalizeStorageKey(raw);
  } catch {
    return undefined;
  }
};

export const ownedStorageKey = (sessionId: string, raw: string | undefined): string | undefined => {
  const key = raw ? tryKey(raw) : undefined;
  return key?.startsWith(`${sessionVideoPrefix(sessionId)}/`) ? key : undefined;
};

export const usableType = (v: string | undefined): string | undefined => {
  const n = v ? media.normalizeMediaType(v) : "";
  return n && n !== "application/octet-stream" ? n : undefined;
};

export const toArtifactItem = <T extends Record<string, unknown>>(
  stored: StoredVideo | undefined,
  mediaType: string,
  bytes: number,
  extra: T,
) => {
  if (!stored) return { ...extra, mediaType, bytes };
  const { key: storageKey, path: storagePath, ...rest } = stored;
  return {
    ...rest,
    ...extra,
    storageKey,
    ...(storagePath && { storagePath }),
    mediaType: usableType(stored.mediaType) ?? mediaType,
    bytes: stored.bytes,
  };
};

export async function resolveSandbox(
  ctx: { readonly abortSignal: AbortSignal; getSandbox(): Promise<SandboxSession> },
  label: string,
  allowFallback: boolean,
): Promise<{ readonly sandbox?: SandboxSession; readonly error?: Error }> {
  try {
    return { sandbox: await ctx.getSandbox() };
  } catch (error) {
    if (ctx.abortSignal.aborted) throw error;
    const wrapped = new Error(`${label} requires an agent sandbox.`, { cause: error });
    if (allowFallback) return { error: wrapped };
    throw wrapped;
  }
}

export async function signSessionKey(
  storage: VideoStorage | undefined,
  key: string,
  signal: AbortSignal,
): Promise<string | null> {
  if (!storage?.getSignedUrl) return null;
  const raw = await storage.getSignedUrl({ key, expiresInSeconds: 900, signal }).catch(() => null);
  if (!raw) return null;
  return (
    (await media.assertSafePublicUrl(raw, { resolveDns: false }).catch(() => undefined))?.href ??
    null
  );
}

export async function cleanupStoredKeys(
  storage: VideoStorage | undefined,
  keys: readonly string[],
): Promise<void> {
  const del = storage?.delete;
  if (del && keys.length) {
    await Promise.allSettled(keys.map((key) => del({ key, signal: AbortSignal.timeout(15_000) })));
  }
}

export async function readSandboxBounded(
  sandbox: SandboxSession,
  path: string,
  maxBytes: number,
  signal: AbortSignal,
  limitErrorMessage: string,
): Promise<Uint8Array | null> {
  const stream = await sandbox.readFile({ path, signal });
  if (!stream) return null;
  try {
    return await media.readBoundedStream(stream, maxBytes, { signal });
  } catch (error) {
    if (error instanceof media.StreamLimitExceededError) throw new Error(limitErrorMessage);
    throw error;
  }
}

export function formatWarnings(warnings: readonly unknown[] | undefined): string[] {
  const out = new Set<string>();
  for (const w of warnings ?? []) {
    const r = asRecord(w);
    const d = readStr(r?.details) ?? readStr(r?.message);
    const p = typeof r?.type === "string" ? WARN_PREFIX[r.type] : undefined;
    const name = readStr(r?.feature) ?? readStr(r?.setting);
    const text =
      typeof w === "string"
        ? w.trim()
        : p
          ? `${p}${name ? ` ${name}` : ""}${d ? `: ${d}` : ""}`
          : (d ?? (r ? JSON.stringify(w) : String(w)));
    if (text) out.add(text);
  }
  return [...out];
}

function sanitizeMetaValue(value: unknown, depth: number): unknown {
  if (depth > 6 || value === undefined) return undefined;
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string") {
    return value.length > 4096 || /^data:/i.test(value) || SENSITIVE_META_VAL_RE.test(value.trim())
      ? undefined
      : value;
  }
  if (Array.isArray(value)) {
    const out = value
      .slice(0, 64)
      .map((item) => sanitizeMetaValue(item, depth + 1))
      .filter((v) => v !== undefined);
    return out.length ? out : undefined;
  }
  const rec = asRecord(value);
  if (!rec) return undefined;
  const out: Record<string, unknown> = {};
  let keys = 0;
  for (const [k, v] of Object.entries(rec)) {
    if (SENSITIVE_META_KEY_RE.test(k)) continue;
    const clean = sanitizeMetaValue(v, depth + 1);
    if (clean !== undefined) {
      out[k] = clean;
      if (++keys >= 64) break;
    }
  }
  return keys ? out : undefined;
}

export const sanitizeProviderMetadata = (
  meta: unknown,
): Readonly<Record<string, unknown>> | undefined => asRecord(sanitizeMetaValue(meta, 0));

export function validateMediaKind(
  mt: string,
  allowed: readonly ("image" | "video" | "audio")[],
  target: string,
  mode: "video" | "keyframe" | "inspect" = "video",
): void {
  const norm = media.normalizeMediaType(mt);
  if (norm === "image/svg+xml") {
    throw new Error(
      `SVG images are not supported${mode === "video" ? " by video models" : ""} for ${target}; convert SVG to PNG, JPEG, WebP, or GIF first.`,
    );
  }
  if (HEIF_TYPES.has(norm)) {
    throw new Error(
      mode === "keyframe"
        ? `Unsupported image format "${norm}" for ${target}; convert HEIC/AVIF images to PNG, JPEG, or WebP first.`
        : `HEIC/AVIF images are not supported by video models for ${target}; convert to PNG or JPEG first.`,
    );
  }
  const k = media.mediaKind(norm);
  if (k === "other" || !allowed.includes(k)) {
    throw new Error(
      mode === "inspect"
        ? `Input ${target} is "${norm}", not a video.`
        : mode === "keyframe"
          ? `Unsupported media type "${norm}" for ${target}; expected a raster image (PNG, JPEG, WebP, or GIF).`
          : `Unsupported media type "${mt}" for ${target}.`,
    );
  }
}

export interface ResolveSessionAssetOptions {
  readonly sessionId: string;
  readonly storage?: VideoStorage;
  readonly sandbox?: SandboxSession;
  readonly sandboxError?: Error;
  readonly signal: AbortSignal;
  readonly allowed: readonly ("image" | "video" | "audio")[];
  readonly mode: "video" | "keyframe" | "inspect";
  readonly urlMode: "forward" | "download";
  readonly preferUrl?: boolean;
  readonly slot?: string;
  readonly defaultUrlType?: string;
  readonly maxSandboxBytes: number;
  readonly maxStorageBytes: number;
  readonly usedBytes?: number;
}

export type ResolvedSessionAsset =
  | {
      readonly kind: "url";
      readonly url: string;
      readonly mediaType?: string;
      readonly dimensions?: ImageDimensions;
      readonly asset?: t.SessionMediaAsset;
      readonly ownedKey?: string;
    }
  | {
      readonly kind: "bytes";
      readonly data: Uint8Array;
      readonly mediaType: string;
      readonly fromStorageKey?: string;
      readonly sandboxPath?: string;
      readonly dimensions?: ImageDimensions;
      readonly asset?: t.SessionMediaAsset;
      readonly ownedKey?: string;
    };

export async function resolveSessionAssetInput(
  rawRef: string,
  opts: ResolveSessionAssetOptions,
): Promise<ResolvedSessionAsset> {
  const trimmed = rawRef.trim();
  const { sessionId, storage, sandbox, signal, allowed, mode, urlMode } = opts;
  const used = opts.usedBytes ?? 0;
  const [remSb, remSt] = [opts.maxSandboxBytes - used, opts.maxStorageBytes - used];
  const target = mode === "keyframe" ? `reference "${trimmed}"` : `"${trimmed}"`;

  if (media.isUrlLike(trimmed)) {
    if (urlMode === "download") {
      const dl = await media.downloadVideoBytes(trimmed, { maxBytes: remSt, signal });
      return finishBytes(trimmed, dl.data, {
        declared: dl.mediaType ?? media.mediaTypeFromUrl(trimmed),
        rem: remSt,
        cap: opts.maxStorageBytes,
        opts,
      });
    }
    const safe = await media.assertSafePublicUrl(trimmed, { resolveDns: false });
    const inf = media.mediaTypeFromUrl(safe.href);
    if (inf) {
      validateMediaKind(
        inf,
        allowed,
        mode === "keyframe"
          ? `reference URL "${trimmed}"`
          : `"${opts.slot ?? "input"}" URL "${trimmed}"`,
        mode,
      );
    }
    return { kind: "url", url: safe.href, mediaType: inf ?? opts.defaultUrlType };
  }

  const directOwned = ownedStorageKey(sessionId, trimmed);
  if (
    urlMode === "forward" &&
    opts.preferUrl &&
    opts.slot !== "start" &&
    directOwned &&
    storage?.getSignedUrl
  ) {
    const dt = media.mediaTypeForPath(directOwned) ?? opts.defaultUrlType;
    if (dt) {
      validateMediaKind(dt, allowed, target, mode);
      const signed = await signSessionKey(storage, directOwned, signal);
      if (signed) return { kind: "url", url: signed, mediaType: dt, ownedKey: directOwned };
    }
  }

  const foundAsset =
    storage?.get || sandbox
      ? await findManifestAsset({ sessionId, storage, sandbox, signal }, trimmed)
      : undefined;
  const matchedByIdOrKey =
    foundAsset !== undefined &&
    (foundAsset.id.toLowerCase() === trimmed.toLowerCase() || foundAsset.storageKey === trimmed);
  const asset = matchedByIdOrKey ? foundAsset : undefined;
  const dims =
    asset?.width && asset?.height ? { width: asset.width, height: asset.height } : undefined;
  const assetType = usableType(asset?.mediaType);

  if (asset) {
    if (mode === "keyframe" && media.mediaKind(asset.mediaType) === "video") {
      throw new Error(
        `Asset "${asset.id}" is a video, not an image. Use video__inspect to extract a still frame first.`,
      );
    }
    if (
      mode === "inspect" &&
      (asset.kind === "keyframe" || media.mediaKind(asset.mediaType) === "image")
    ) {
      throw new Error(`Asset "${asset.id}" is an image (${asset.mediaType}), not a video.`);
    }
    if (assetType) {
      validateMediaKind(
        assetType,
        allowed,
        mode === "keyframe" ? `reference "${asset.id}"` : target,
        mode,
      );
    }
  }

  const ownedKey = ownedStorageKey(sessionId, asset?.storageKey) ?? directOwned;
  const tryPubUrl = async () =>
    asset?.url && asset.visibility !== "private" && media.isUrlLike(asset.url)
      ? (await media.assertSafePublicUrl(asset.url, { resolveDns: false }).catch(() => undefined))
          ?.href
      : undefined;

  const urlRes = (url: string, fallbackType?: string): ResolvedSessionAsset => {
    const inf = assetType ?? fallbackType ?? opts.defaultUrlType;
    if (inf) validateMediaKind(inf, allowed, target, mode);
    return { kind: "url", url, mediaType: inf, dimensions: dims, asset, ownedKey };
  };

  if (urlMode === "forward") {
    if (opts.preferUrl && ownedKey && storage?.getSignedUrl) {
      const inf = assetType ?? media.mediaTypeForPath(ownedKey) ?? opts.defaultUrlType;
      if (inf) {
        validateMediaKind(inf, allowed, target, mode);
        const signed = await signSessionKey(storage, ownedKey, signal);
        if (signed)
          return { kind: "url", url: signed, mediaType: inf, dimensions: dims, asset, ownedKey };
      }
    }
    if (opts.preferUrl || (!ownedKey && !asset?.path)) {
      const pubUrl = await tryPubUrl();
      if (pubUrl) return urlRes(pubUrl, media.mediaTypeFromUrl(pubUrl));
    }
  }

  const matchedById = asset !== undefined && asset.id.toLowerCase() === trimmed.toLowerCase();
  const sandboxPath = matchedById ? asset.path : (asset?.path ?? trimmed);
  let data: Uint8Array | null = null;
  let declared: string | undefined;
  let fromStorageKey: string | undefined;
  let resolvedSandboxPath: string | undefined;

  if (sandboxPath && sandbox) {
    if (remSb > 0) {
      const label =
        mode === "keyframe" ? "Reference image" : mode === "inspect" ? "Video" : "Media";
      const suffix = mode === "inspect" ? "size" : "input size";
      data = await readSandboxBounded(
        sandbox,
        sandboxPath,
        remSb,
        signal,
        `${label} "${trimmed}" exceeds maximum allowed ${suffix} of ${opts.maxSandboxBytes} bytes.`,
      );
      if (data) resolvedSandboxPath = sandboxPath;
    } else if (!ownedKey) {
      throw new Error(
        `Total input media size exceeds maximum allowed size of ${opts.maxSandboxBytes} bytes.`,
      );
    }
  } else if (mode === "keyframe" && remSb <= 0) {
    throw new Error(
      `Total input media size exceeds maximum allowed size of ${opts.maxSandboxBytes} bytes.`,
    );
  }

  if (data === null && ownedKey && storage?.get) {
    if (remSt <= 0) {
      throw new Error(
        `Total input media size exceeds maximum allowed size of ${opts.maxStorageBytes} bytes.`,
      );
    }
    const stored = await storage.get({ key: ownedKey, signal });
    if (stored) [data, declared, fromStorageKey] = [stored.data, stored.mediaType, stored.key];
  }

  if (data === null) {
    const fbUrl =
      (ownedKey && !storage?.get ? await signSessionKey(storage, ownedKey, signal) : null) ??
      (await tryPubUrl());
    if (fbUrl) {
      if (urlMode === "download") {
        const dl = await media.downloadVideoBytes(fbUrl, { maxBytes: remSt, signal });
        return finishBytes(trimmed, dl.data, {
          declared: dl.mediaType ?? assetType ?? media.mediaTypeForPath(ownedKey ?? trimmed),
          rem: remSt,
          cap: opts.maxStorageBytes,
          asset,
          ownedKey,
          dimensions: dims,
          opts,
        });
      }
      return urlRes(fbUrl, media.mediaTypeFromUrl(fbUrl));
    }
  }

  if (data === null) throw notFoundError(trimmed, opts);

  return finishBytes(trimmed, data, {
    declared,
    fromStorageKey,
    sandboxPath: resolvedSandboxPath,
    rem: fromStorageKey ? remSt : remSb,
    cap: fromStorageKey ? opts.maxStorageBytes : opts.maxSandboxBytes,
    asset,
    ownedKey,
    dimensions: dims,
    opts,
  });
}

function notFoundError(trimmed: string, opts: ResolveSessionAssetOptions): Error {
  const { mode, sandbox, storage, sandboxError, slot } = opts;
  if (mode === "inspect") {
    return new Error(`Video "${trimmed}" not found in session manifest, sandbox, or storage.`);
  }
  if (mode === "keyframe") {
    if (sandbox) {
      return new Error(
        `Reference image not found in session manifest, sandbox${storage?.get ? ", or storage" : ""}: ${trimmed}`,
      );
    }
    if (storage?.get) {
      return new Error(
        `Reference image "${trimmed}" not found in session manifest or storage, and no agent sandbox is configured.`,
      );
    }
    return sandboxError ?? new Error("Reading local reference images requires an agent sandbox.");
  }
  if (sandbox)
    return new Error(`File not found in sandbox${storage?.get ? " or storage" : ""}: ${trimmed}`);
  if (slot === "video" && storage?.get) {
    return new Error(`Video "${trimmed}" not found in storage and no sandbox is configured.`);
  }
  return sandboxError ?? new Error("Reading local input files requires an agent sandbox.");
}

function finishBytes(
  trimmed: string,
  data: Uint8Array,
  info: {
    readonly declared?: string;
    readonly fromStorageKey?: string;
    readonly sandboxPath?: string;
    readonly rem: number;
    readonly cap: number;
    readonly asset?: t.SessionMediaAsset;
    readonly ownedKey?: string;
    readonly dimensions?: ImageDimensions;
    readonly opts: ResolveSessionAssetOptions;
  },
): Extract<ResolvedSessionAsset, { readonly kind: "bytes" }> {
  const { mode, allowed } = info.opts;
  if (!data.byteLength) {
    throw new Error(
      mode === "inspect"
        ? `Video "${trimmed}" is empty.`
        : mode === "keyframe"
          ? `Reference image file is empty: ${trimmed}`
          : `Media file is empty: ${trimmed}`,
    );
  }
  if (data.byteLength > info.rem) {
    throw new Error(
      mode === "inspect"
        ? `Video "${trimmed}" (${data.byteLength} bytes) exceeds ${info.cap} bytes.`
        : mode === "keyframe"
          ? `Reference image "${trimmed}" exceeds maximum allowed input size of ${info.cap} bytes.`
          : `Media "${trimmed}" (${info.cap - info.rem + data.byteLength} total bytes) exceeds maximum allowed size of ${info.cap} bytes.`,
    );
  }
  const target = mode === "keyframe" ? `reference "${trimmed}"` : `"${trimmed}"`;
  const pathType = media.mediaTypeForPath(info.sandboxPath ?? trimmed);
  const mediaType =
    media.detectMediaType(data) ??
    usableType(info.declared) ??
    usableType(info.asset?.mediaType) ??
    (mode === "video" ? undefined : pathType);
  if (!mediaType) {
    if (pathType === "image/svg+xml" || (pathType && HEIF_TYPES.has(pathType))) {
      validateMediaKind(pathType, allowed, target, mode);
    }
    throw new Error(
      mode === "keyframe"
        ? `Unsupported or unrecognized reference image format: ${trimmed}`
        : `Unsupported or unrecognized media file format: ${trimmed}`,
    );
  }
  validateMediaKind(mediaType, allowed, target, mode);
  return {
    kind: "bytes",
    data,
    mediaType,
    ...(info.fromStorageKey && { fromStorageKey: info.fromStorageKey }),
    ...(info.sandboxPath && { sandboxPath: info.sandboxPath }),
    ...(info.dimensions && { dimensions: info.dimensions }),
    ...(info.asset && { asset: info.asset }),
    ...(info.ownedKey && { ownedKey: info.ownedKey }),
  };
}

export interface PreviewImageItem {
  readonly path?: string;
  readonly storageKey?: string;
  readonly mediaType: string;
  readonly bytes: number;
  readonly filename?: string;
}

export async function buildImageModelOutput(
  output: unknown,
  ctx: Pick<ToolModelOutputContext, "getSandbox">,
  config: t.VideoExtensionConfig,
  attachWith: (attach: (item: PreviewImageItem) => Promise<boolean>) => Promise<void>,
): Promise<ToolModelOutput> {
  const parts: ToolModelOutputPart[] = [toolOutputPart.text(JSON.stringify(output))];
  const sandbox = await ctx.getSandbox().catch(() => undefined);
  const storage = resolveConfiguredStorage(config.storage);
  const signal = AbortSignal.timeout(30_000);
  let totalBytes = 0;

  await attachWith(async (item) => {
    if (
      item.bytes > MAX_MODEL_OUTPUT_IMAGE_BYTES ||
      totalBytes + item.bytes > MAX_MODEL_OUTPUT_TOTAL_IMAGE_BYTES
    ) {
      return false;
    }
    let bytes: Uint8Array | undefined;
    if (item.path && sandbox) {
      bytes =
        (await readSandboxBounded(
          sandbox,
          item.path,
          MAX_MODEL_OUTPUT_IMAGE_BYTES,
          signal,
          "Preview image too large.",
        ).catch(() => null)) ?? undefined;
    }
    if (!bytes && item.storageKey && storage?.get) {
      const stored = await storage.get({ key: item.storageKey, signal }).catch(() => null);
      if (stored && stored.data.byteLength <= MAX_MODEL_OUTPUT_IMAGE_BYTES) bytes = stored.data;
    }
    if (
      !bytes?.byteLength ||
      bytes.byteLength > MAX_MODEL_OUTPUT_IMAGE_BYTES ||
      totalBytes + bytes.byteLength > MAX_MODEL_OUTPUT_TOTAL_IMAGE_BYTES
    ) {
      return false;
    }
    totalBytes += bytes.byteLength;
    const base64 = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
    const filename = item.filename ?? pathBasename(item.path) ?? pathBasename(item.storageKey);
    parts.push(
      toolOutputPart.file(base64, { mediaType: item.mediaType, ...(filename && { filename }) }),
    );
    return true;
  });

  return toolOutput.content(parts);
}
