import { createHash } from "node:crypto";

import { generateImage } from "ai";
import type { SandboxSession } from "eve/sandbox";
import type { ToolModelOutput, ToolModelOutputContext } from "eve/tools";

import { assertModelAllowedByFilter } from "./catalog.ts";
import { recordSessionAssetsBestEffort, sessionVideoPrefix } from "./manifest.ts";
import * as media from "./media.ts";
import { DEFAULT_IMAGE_MODEL, resolveConfiguredImageModel } from "./model.ts";
import { probeImageDimensions } from "./probe.ts";
import * as sh from "./shared.ts";
import { resolveConfiguredStorage } from "./storage/default.ts";
import type * as t from "./types.ts";

export { DEFAULT_IMAGE_MODEL };
export const MAX_KEYFRAME_REFERENCES = 8;
export const MAX_KEYFRAMES_PER_CALL = 4;
export const MAX_MODEL_OUTPUT_IMAGE_BYTES = sh.MAX_MODEL_OUTPUT_IMAGE_BYTES;
export const MAX_MODEL_OUTPUT_IMAGES = 4;

const NO_DEST =
  'No keyframe output destination is configured. Configure video storage or pass "path".';
const SIZE_RE = /^([1-9]\d*)x([1-9]\d*)$/i;

type GenerateImageOpts = Parameters<typeof generateImage>[0];
type ImagePromptEntry = Exclude<GenerateImageOpts["prompt"], string>["images"][number];

export interface KeyframeToolContext {
  readonly abortSignal: AbortSignal;
  readonly callId: string;
  readonly session: { readonly id: string };
  getSandbox(): Promise<SandboxSession>;
}

export async function generateKeyframe(
  config: t.VideoExtensionConfig,
  input: t.GenerateKeyframeToolInput,
  ctx: KeyframeToolContext,
): Promise<t.GenerateKeyframeToolOutput> {
  const signal = ctx.abortSignal;
  signal.throwIfAborted();

  const { modelId, model, isCustomInstance } = resolveConfiguredImageModel(config, input.model);
  const prompt = input.prompt.trim();
  if (!prompt) throw new Error("Keyframe prompt must be a non-empty string.");
  await assertModelAllowedByFilter(
    config,
    { kind: "image", modelId, isCustomInstance },
    { signal },
  );
  for (const k of ["path", "name"] as const) {
    if (input[k] !== undefined && !input[k].trim()) {
      throw new Error(`Input "${k}" must be a non-empty string.`);
    }
  }
  if (input.references && input.references.length > MAX_KEYFRAME_REFERENCES) {
    throw new Error(`At most ${MAX_KEYFRAME_REFERENCES} reference images are allowed.`);
  }
  if (input.references?.some((r) => !r.trim())) {
    throw new Error('Entries in "references" must be non-empty.');
  }

  const lim = config.limits;
  const n = sh.pos(input.n ?? 1, 'keyframe count "n"', true);
  const maxAllowed = Math.min(
    MAX_KEYFRAMES_PER_CALL,
    sh.pos(lim?.maxVideosPerCall ?? MAX_KEYFRAMES_PER_CALL, "limits.maxVideosPerCall", true),
  );
  if (n > maxAllowed) {
    throw new Error(
      `Requested ${n} keyframes; exceeds the maximum of ${maxAllowed} keyframe(s) per call.`,
    );
  }
  if (input.seed !== undefined && !Number.isInteger(input.seed)) {
    throw new Error(`Invalid seed: ${input.seed}.`);
  }

  const size = input.size !== undefined ? normalizeKeyframeSize(input.size) : undefined;
  const aspectRatio = resolveKeyframeAspectRatio(
    input.aspectRatio,
    size === undefined ? config.defaults?.aspectRatio : undefined,
  );
  const outputPath = input.path?.trim();
  const maxIn = sh.pos(lim?.maxInputBytes ?? media.DEFAULT_MAX_INPUT_BYTES, "maxInputBytes");
  const maxOut = sh.pos(lim?.maxOutputBytes ?? media.DEFAULT_MAX_OUTPUT_BYTES, "maxOutputBytes");
  const storage = resolveConfiguredStorage(config.storage);
  if (!storage && !outputPath) throw new Error(NO_DEST);

  const refs = input.references ?? [];
  const hasLocalRef = refs.some((r) => !media.isUrlLike(r));
  const sb =
    outputPath || hasLocalRef
      ? await sh.resolveSandbox(
          ctx,
          outputPath ? 'Writing to "path"' : "Reading local reference images",
          !outputPath,
        )
      : undefined;

  const resolvedImages: ImagePromptEntry[] = [];
  let totalInputBytes = 0;
  for (const rawRef of refs) {
    signal.throwIfAborted();
    const loaded = await sh.resolveSessionAssetInput(rawRef, {
      sessionId: ctx.session.id,
      storage,
      sandbox: sb?.sandbox,
      sandboxError: sb?.error,
      signal,
      allowed: ["image"],
      mode: "keyframe",
      urlMode: "forward",
      maxSandboxBytes: maxIn,
      maxStorageBytes: maxIn,
      usedBytes: totalInputBytes,
    });
    if (loaded.kind === "url") {
      resolvedImages.push(loaded.url);
    } else {
      totalInputBytes += loaded.data.byteLength;
      resolvedImages.push(loaded.data);
    }
  }

  const aiModel: object = model;
  const res = await generateImage({
    model: aiModel as GenerateImageOpts["model"],
    prompt: resolvedImages.length > 0 ? { text: prompt, images: resolvedImages } : prompt,
    n,
    ...(aspectRatio !== undefined && { aspectRatio }),
    ...(size !== undefined && { size }),
    ...(input.seed !== undefined && { seed: input.seed }),
    ...(config.providerOptions !== undefined && {
      providerOptions: config.providerOptions as GenerateImageOpts["providerOptions"],
    }),
    maxRetries: 0,
    abortSignal: signal,
    headers: {
      "idempotency-key": createHash("sha256")
        .update(`keyframe:${ctx.session.id}:${ctx.callId}`)
        .digest("hex"),
    },
  });

  if (!res.images.length) throw new Error("The image model returned no images.");

  const rawName = input.name?.trim() || sh.pathBasename(outputPath);
  const slug = rawName ? media.sanitizeMediaName(rawName) : undefined;
  const baseId = sh.uid("kf");
  const dir = `${sessionVideoPrefix(ctx.session.id)}/keyframes/${sh.day()}`;
  const storedKeys: string[] = [];
  const pendingItems: Omit<t.GeneratedKeyframeItem, "id">[] = [];

  try {
    for (let i = 0; i < res.images.length; i += 1) {
      signal.throwIfAborted();
      const image = res.images[i];
      const bytes = image.uint8Array;
      if (!bytes.byteLength) throw new Error("The image model returned an empty image payload.");
      if (bytes.byteLength > maxOut) {
        throw new Error(`Keyframe image (${bytes.byteLength} bytes) exceeds ${maxOut} bytes.`);
      }
      const mediaType =
        media.detectMediaType(bytes) ?? sh.usableType(image.mediaType) ?? "image/png";
      const dims = probeImageDimensions(bytes);
      const filename = `${slug ? `${slug}-` : ""}${baseId}${i ? `-${i}` : ""}${media.extensionForMediaType(mediaType)}`;
      const stored = storage
        ? await storage.put({
            key: `${dir}/${filename}`,
            data: bytes,
            mediaType,
            filename,
            metadata: { model: modelId, sessionId: ctx.session.id, kind: "keyframe" },
            signal,
          })
        : undefined;
      if (stored) storedKeys.push(stored.key);
      const writtenPath = sb?.sandbox && outputPath ? media.videoPath(outputPath, i) : undefined;
      if (writtenPath) {
        await sb!.sandbox!.writeBinaryFile({ path: writtenPath, content: bytes, signal });
      }
      pendingItems.push(
        sh.toArtifactItem(stored, mediaType, bytes.byteLength, {
          ...(slug && { name: slug }),
          ...(dims && { width: dims.width, height: dims.height }),
          ...(writtenPath && { path: writtenPath }),
        }),
      );
    }
  } catch (error) {
    await sh.cleanupStoredKeys(storage, storedKeys);
    throw error;
  }

  const recorded = await recordSessionAssetsBestEffort(
    { sessionId: ctx.session.id, storage, sandbox: sb?.sandbox, signal },
    pendingItems.map(({ storagePath: _sp, ...item }) => ({
      ...item,
      kind: "keyframe" as const,
      prompt,
      model: modelId,
      ...(input.seed !== undefined && { seed: input.seed }),
    })),
  );

  const warnings = sh.formatWarnings(res.warnings);
  const providerMetadata = sh.sanitizeProviderMetadata(res.providerMetadata);
  return {
    status: "completed",
    model: modelId,
    keyframes: pendingItems.map((item, idx) => ({
      ...(recorded[idx]?.id && { id: recorded[idx].id }),
      ...item,
    })),
    ...(warnings.length > 0 && { warnings }),
    publish: input.publish ?? true,
    ...(providerMetadata && { providerMetadata }),
  };
}

export async function buildKeyframeModelOutput(
  output: t.GenerateKeyframeToolOutput,
  ctx: Pick<ToolModelOutputContext, "getSandbox">,
  config: t.VideoExtensionConfig,
): Promise<ToolModelOutput> {
  return sh.buildImageModelOutput(output, ctx, config, async (attach) => {
    for (const item of output.keyframes.slice(0, MAX_MODEL_OUTPUT_IMAGES)) {
      await attach({
        path: item.path,
        storageKey: item.storageKey,
        mediaType: item.mediaType,
        bytes: item.bytes,
        filename:
          sh.pathBasename(item.path) ??
          sh.pathBasename(item.storageKey) ??
          (item.id ? `${item.id}${media.extensionForMediaType(item.mediaType)}` : undefined),
      });
    }
  });
}

function resolveKeyframeAspectRatio(
  explicit: string | undefined,
  configuredDefault: string | undefined,
): `${number}:${number}` | undefined {
  if (explicit !== undefined) {
    const normalized = media.normalizeAspectRatio(explicit);
    if (normalized === "adaptive") {
      throw new Error(
        'Keyframe aspectRatio cannot be "auto" or "adaptive"; pass an explicit ratio such as "16:9", "9:16", or "1:1".',
      );
    }
    return normalized;
  }
  if (configuredDefault !== undefined) {
    const normalized = media.normalizeAspectRatio(configuredDefault);
    return normalized === "adaptive" ? undefined : normalized;
  }
  return undefined;
}

function normalizeKeyframeSize(value: string): `${number}x${number}` {
  const m = SIZE_RE.exec(value.trim());
  if (m) return `${Number(m[1])}x${Number(m[2])}`;
  throw new Error(
    `Invalid keyframe size "${value}". Expected "<width>x<height>" such as "1280x720".`,
  );
}
