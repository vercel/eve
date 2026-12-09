import type { SandboxSession } from "eve/sandbox";

import {
  findManifestAsset,
  recordSessionAssetsBestEffort,
  sessionVideoPrefix,
} from "./manifest.ts";
import * as media from "./media.ts";
import { probeVideoMetadata } from "./probe.ts";
import * as sh from "./shared.ts";
import { resolveConfiguredStorage } from "./storage/default.ts";
import type * as t from "./types.ts";

export interface PublishToolContext {
  readonly abortSignal: AbortSignal;
  readonly session: { readonly id: string };
  getSandbox(): Promise<SandboxSession>;
}

const NO_STORAGE =
  "Publishing a video requires configured video storage (storage is currently disabled).";

export async function publishVideo(
  config: t.VideoExtensionConfig,
  input: t.PublishVideoToolInput,
  ctx: PublishToolContext,
): Promise<t.PublishVideoToolOutput> {
  const signal = ctx.abortSignal;
  signal.throwIfAborted();

  const videoRef = input.video.trim();
  if (!videoRef) throw new Error('Input "video" must be a non-empty string.');
  if (media.isUrlLike(videoRef)) {
    throw new Error(
      'Input "video" for publish must be a session take ID, a session storageKey, or a sandbox path (not a remote URL).',
    );
  }
  for (const k of ["title", "name", "caption"] as const) {
    if (input[k] !== undefined && !input[k].trim()) {
      throw new Error(`Input "${k}" must be a non-empty string.`);
    }
  }

  const [title, caption] = [input.title?.trim(), input.caption?.trim()];
  const requestedSlug = input.name ? media.sanitizeMediaName(input.name) : undefined;
  const maxOut = sh.pos(
    config.limits?.maxOutputBytes ?? media.DEFAULT_MAX_OUTPUT_BYTES,
    "maxOutputBytes",
  );
  const storage = resolveConfiguredStorage(config.storage);
  const sandbox = await ctx.getSandbox().catch(() => undefined);

  const finish = async (
    item: Omit<t.GeneratedVideoItem, "id">,
    meta: { sourceId?: string; prompt?: string; model?: string; jobId?: string },
  ): Promise<t.PublishVideoToolOutput> => {
    const { storagePath: _sp, lastFrameUrl: _lf, ...manifestFields } = item;
    const recorded = await recordSessionAssetsBestEffort(
      { sessionId: ctx.session.id, storage, sandbox, signal },
      [{ ...manifestFields, kind: "published", ...(title && { title }), ...meta }],
    );
    const cutId = recorded[0]?.id;
    return {
      status: "published",
      publish: true,
      ...(cutId && { id: cutId }),
      ...(meta.sourceId && { sourceId: meta.sourceId }),
      ...(title && { title }),
      ...(caption && { caption }),
      videos: [{ ...(cutId && { id: cutId }), ...item }],
    };
  };

  const asset = await findManifestAsset(
    { sessionId: ctx.session.id, storage, sandbox, signal },
    videoRef,
  );
  const matchedRef =
    asset !== undefined &&
    (asset.id.toLowerCase() === videoRef.toLowerCase() || asset.storageKey === videoRef);

  if (asset && matchedRef && media.mediaKind(asset.mediaType) !== "video") {
    throw new Error(
      `Asset "${asset.id}" is "${asset.mediaType}", not a video; only video assets can be published.`,
    );
  }

  const manifestOwnedKey =
    asset && matchedRef ? sh.ownedStorageKey(ctx.session.id, asset.storageKey) : undefined;
  const ownedKey = manifestOwnedKey ?? sh.ownedStorageKey(ctx.session.id, videoRef);

  if (ownedKey) {
    if (!storage) {
      if (manifestOwnedKey) throw new Error(NO_STORAGE);
    } else {
      let data: Uint8Array | undefined;
      let declared: string | undefined;
      if (storage.get) {
        const stored = await storage.get({ key: ownedKey, signal });
        if (stored) [data, declared] = [stored.data, stored.mediaType];
        else if (manifestOwnedKey) {
          throw new Error(
            `Stored video "${ownedKey}" for "${asset!.id}" was not found in storage.`,
          );
        }
      } else if (!manifestOwnedKey && storage.getSignedUrl) {
        const signed = await sh.signSessionKey(storage, ownedKey, signal);
        if (signed) {
          ({ data, mediaType: declared } = await media.downloadVideoBytes(signed, {
            maxBytes: maxOut,
            signal,
          }));
        }
      }

      if (data || manifestOwnedKey) {
        let bytes = asset?.bytes ?? 0;
        let mediaType = asset?.mediaType ?? "";
        let [width, height, durationSeconds, hasAudio] = [
          asset?.width,
          asset?.height,
          asset?.durationSeconds,
          asset?.hasAudio,
        ];
        if (data) {
          if (!data.byteLength) throw new Error(`Stored video "${ownedKey}" is empty.`);
          if (data.byteLength > maxOut) {
            throw new Error(
              `Stored video "${ownedKey}" (${data.byteLength} bytes) exceeds ${maxOut} bytes.`,
            );
          }
          const resolvedType =
            media.detectMediaType(data) ??
            sh.usableType(declared) ??
            (manifestOwnedKey ? asset!.mediaType : media.mediaTypeForPath(ownedKey));
          if (!resolvedType || media.mediaKind(resolvedType) !== "video") {
            throw new Error(
              `Stored asset "${ownedKey}" is "${resolvedType ?? "unknown"}", not a video; only video assets can be published.`,
            );
          }
          [bytes, mediaType] = [data.byteLength, resolvedType];
          if (
            width === undefined ||
            height === undefined ||
            durationSeconds === undefined ||
            hasAudio === undefined
          ) {
            const p = probeVideoMetadata(data);
            width ??= p.width;
            height ??= p.height;
            durationSeconds ??= p.durationSeconds;
            hasAudio ??= p.hasAudio;
          }
        }
        const src = manifestOwnedKey ? asset : undefined;
        const name =
          requestedSlug ?? src?.name ?? (title ? media.sanitizeMediaName(title) : undefined);
        return finish(
          {
            ...(name && { name }),
            ...(src?.url && { url: src.url }),
            ...(src?.downloadUrl && { downloadUrl: src.downloadUrl }),
            storageKey: ownedKey,
            ...(src?.path && { path: src.path }),
            mediaType,
            bytes,
            ...(width !== undefined && { width }),
            ...(height !== undefined && { height }),
            ...(durationSeconds !== undefined && { durationSeconds }),
            ...(hasAudio !== undefined && { hasAudio }),
            ...(src?.seed !== undefined && { seed: src.seed }),
            ...(src?.visibility && { visibility: src.visibility }),
            ...(src?.expiresAt && { expiresAt: src.expiresAt }),
          },
          src ? { sourceId: src.id, prompt: src.prompt, model: src.model, jobId: src.jobId } : {},
        );
      }
    }
  }

  if (!storage) throw new Error(NO_STORAGE);
  const sandboxPath = asset?.path && matchedRef ? asset.path : videoRef;
  if (!sandbox) {
    if (ownedKey && !storage.get && !storage.getSignedUrl) {
      throw new Error(
        `Configured video storage does not support reading "${ownedKey}" ("get" is unavailable); pass a manifest take ID or sandbox path.`,
      );
    }
    throw new Error(
      `Video "${videoRef}" was not found in session storage and no agent sandbox is configured to read local files.`,
    );
  }

  const bytes = await sh.readSandboxBounded(
    sandbox,
    sandboxPath,
    maxOut,
    signal,
    `Video "${sandboxPath}" exceeds maximum allowed size of ${maxOut} bytes.`,
  );
  if (!bytes) throw new Error(`Video file not found in sandbox or session storage: ${videoRef}`);
  if (!bytes.byteLength) throw new Error(`Video file is empty: ${sandboxPath}`);
  const mediaType = media.detectMediaType(bytes) ?? media.mediaTypeForPath(sandboxPath);
  if (!mediaType || media.mediaKind(mediaType) !== "video") {
    throw new Error(
      `Unsupported or non-video file format "${mediaType ?? "unknown"}" for "${sandboxPath}"; expected MP4, WebM, or MOV video.`,
    );
  }

  const probed = probeVideoMetadata(bytes);
  const slug =
    requestedSlug ??
    media.sanitizeMediaName(title ?? sh.pathBasename(sandboxPath) ?? "") ??
    asset?.name;
  const filename = `${slug ? `${slug}-` : ""}${sh.uid("cut")}${media.extensionForMediaType(mediaType)}`;
  const stored = await storage.put({
    key: `${sessionVideoPrefix(ctx.session.id)}/${sh.day()}/${filename}`,
    data: bytes,
    mediaType,
    filename,
    metadata: {
      sessionId: ctx.session.id,
      kind: "published",
      ...(title && { title }),
      ...(asset?.id && { sourceId: asset.id }),
    },
    signal,
  });

  return finish(
    sh.toArtifactItem(stored, mediaType, bytes.byteLength, {
      ...(slug && { name: slug }),
      path: sandboxPath,
      ...(probed.width !== undefined && { width: probed.width }),
      ...(probed.height !== undefined && { height: probed.height }),
      ...(probed.durationSeconds !== undefined && { durationSeconds: probed.durationSeconds }),
      ...(probed.hasAudio !== undefined && { hasAudio: probed.hasAudio }),
    }),
    { ...(asset?.id && { sourceId: asset.id }) },
  );
}
