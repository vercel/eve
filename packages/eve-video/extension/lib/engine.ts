import { createHash } from "node:crypto";

import {
  experimental_generateVideo as generateVideo,
  experimental_getVideoStatus as getVideoStatus,
  experimental_startVideo as startVideo,
} from "ai";
import type { WorkflowStepToolContext } from "eve/tools";

import { assertModelAllowedByFilter, resolveVideoModelCapabilities } from "./catalog.ts";
import {
  normalizeSessionManifestId,
  recordSessionAssetsBestEffort,
  sessionVideoPrefix,
  type ManifestSandbox,
  type SessionMediaAssetInput,
} from "./manifest.ts";
import * as media from "./media.ts";
import { resolveJobModel, resolveVideoModelForCall } from "./model.ts";
import { type ImageDimensions, probeImageDimensions, probeVideoMetadata } from "./probe.ts";
import * as sh from "./shared.ts";
import { resolveConfiguredStorage } from "./storage/default.ts";
import type { VideoStorage } from "./storage/types.ts";
import type * as t from "./types.ts";

export { sessionVideoPrefix } from "./manifest.ts";
export { cleanupStoredKeys } from "./shared.ts";

const NO_DEST =
  'No video output destination is configured. Configure video storage or pass "path".';
const TRANSIENT_CODES = new Set(
  "ECONNRESET ECONNREFUSED ECONNABORTED ETIMEDOUT EPIPE EAI_AGAIN ENOTFOUND EHOSTUNREACH ENETUNREACH UND_ERR_CONNECT_TIMEOUT UND_ERR_HEADERS_TIMEOUT UND_ERR_BODY_TIMEOUT UND_ERR_SOCKET UND_ERR_CLOSED UND_ERR_ABORTED ERR_SOCKET_CLOSED ERR_STREAM_PREMATURE_CLOSE".split(
    " ",
  ),
);
const MODERATION_RE =
  /(?:moderat(?:ed|ion)|content[\s_-]*policy|safety|policy[\s_-]*violation|sensitive[\s_-]*content|SensitiveContentDetected|CONTENT_BLOCKED|PROHIBITED_CONTENT|unsafe[\s_-]*content|nsfw|blocked[\s_-]*by[\s_-]*(?:safety|filter|policy))/i;

type AiStartOpts = Parameters<typeof startVideo>[0];
type VideoAsset = Extract<
  Awaited<ReturnType<typeof getVideoStatus>>,
  { status: "completed" }
>["videos"][number];
interface ResolvedMedia {
  readonly slot: string;
  readonly frameType?: "first_frame" | "last_frame";
  url?: string;
  data?: Uint8Array;
  mediaType?: string;
  dimensions?: ImageDimensions;
}

export type SubmitVideoStepResult =
  | { readonly kind: "completed"; readonly output: t.GenerateVideoToolOutput }
  | {
      readonly kind: "async";
      readonly handle: t.VideoJobHandle;
      readonly useWebhook: boolean;
      readonly intervalMs: number;
      readonly timeoutMs: number;
    };

export type CheckAndPersistStepResult =
  | {
      readonly status: "pending";
      readonly warnings: readonly string[];
      readonly progress?: number;
    }
  | { readonly status: "completed"; readonly output: t.GenerateVideoToolOutput };

export const createIdempotencyKey = (sessionId: string, callId: string): string =>
  createHash("sha256").update(`${sessionId}:${callId}`).digest("hex");

export async function submitToolVideoJob(
  config: t.VideoExtensionConfig,
  input: t.GenerateVideoToolInput,
  ctx: WorkflowStepToolContext,
  webhookUrlCandidate?: string,
): Promise<SubmitVideoStepResult> {
  const signal = ctx.abortSignal;
  signal.throwIfAborted();

  const { modelId, model, isCustomInstance } = resolveVideoModelForCall(config, input.model);
  const isAsync = typeof model.doStart === "function" && typeof model.doStatus === "function";
  const isEdit = input.video !== undefined && !input.extend;
  const isExtend = input.video !== undefined && Boolean(input.extend);
  const { limits: lim, defaults: def } = config;

  const prompt = input.prompt.trim();
  if (!prompt) throw new Error("Video prompt must be a non-empty string.");
  await assertModelAllowedByFilter(
    config,
    { kind: "video", modelId, isCustomInstance },
    { signal },
  );
  if (input.extend && input.video === undefined) {
    throw new Error('"extend" requires "video" to be provided.');
  }
  if (input.video !== undefined && (input.start !== undefined || input.end !== undefined)) {
    throw new Error('"video" cannot be combined with "start" or "end" frame images.');
  }
  for (const k of ["video", "start", "end", "path", "name"] as const) {
    if (input[k] !== undefined && !input[k].trim()) {
      throw new Error(`Input "${k}" must be a non-empty string.`);
    }
  }
  const capabilities = await resolveVideoModelCapabilities(
    config,
    { modelId, provider: model.provider, isCustomInstance },
    { signal, fetchCatalog: input.video !== undefined && !isCustomInstance },
  );
  if (isEdit && !capabilities.supportsVideoEdit) {
    throw new Error(
      capabilities.supportsVideoExtend
        ? `Model "${modelId}" does not support video editing via "video" (only extension with "extend": true). Choose a video-editing model (such as spacexai/grok-imagine-video or bytedance/seedance-2.5) or pass "extend": true.`
        : `Model "${modelId}" does not support video editing or extension via "video". Choose a video-editing model (such as spacexai/grok-imagine-video or bytedance/seedance-2.5) or extract a frame with inspect and generate a new take from "start".`,
    );
  }
  if (isExtend && !capabilities.supportsVideoExtend) {
    throw new Error(
      capabilities.supportsVideoEdit
        ? `Model "${modelId}" does not support video extension via "extend": true (only in-place editing via "video"). Choose a video-extension model (such as spacexai/grok-imagine-video or bytedance/seedance-2.5) or omit "extend".`
        : `Model "${modelId}" does not support video editing or extension via "video". Choose a video-editing model (such as spacexai/grok-imagine-video or bytedance/seedance-2.5) or extract a frame with inspect and generate a new take from "start".`,
    );
  }
  if (input.references && input.references.length > media.MAX_REFERENCE_COUNT) {
    throw new Error(`At most ${media.MAX_REFERENCE_COUNT} reference items are allowed.`);
  }
  if (input.references?.some((r) => !r.trim())) {
    throw new Error('Entries in "references" must be non-empty.');
  }

  const n = sh.pos(input.n ?? 1, 'video count "n"', true);
  const maxV = sh.pos(lim?.maxVideosPerCall ?? 4, "limits.maxVideosPerCall", true);
  if (n > maxV) {
    throw new Error(
      `Requested ${n} videos; exceeds the configured maximum of ${maxV} videos per call.`,
    );
  }
  if (isAsync) {
    const m =
      typeof model.maxVideosPerCall === "function"
        ? await model.maxVideosPerCall({ modelId: model.modelId })
        : model.maxVideosPerCall;
    if (typeof m === "number" && Number.isInteger(m) && m > 0 && n > m) {
      throw new Error(`Model "${modelId}" allows at most ${m} video(s) per async call.`);
    }
  }

  const maxDur =
    lim?.maxDurationSeconds !== undefined
      ? sh.pos(lim.maxDurationSeconds, "maxDurationSeconds")
      : undefined;
  const duration = isEdit ? undefined : (input.duration ?? def?.duration);
  if ((duration ?? input.duration) !== undefined) {
    sh.pos((duration ?? input.duration)!, "video duration");
  }
  if (duration !== undefined && maxDur !== undefined && duration > maxDur) {
    throw new Error(`Duration ${duration}s exceeds the configured maximum of ${maxDur}s.`);
  }

  const ratioIn =
    isEdit || (capabilities.omitAspectRatioOnExtend && isExtend)
      ? undefined
      : (input.aspectRatio ?? def?.aspectRatio);
  const aspectRatio = ratioIn !== undefined ? media.normalizeAspectRatio(ratioIn) : undefined;
  const resIn =
    capabilities.omitResolutionOnEdit && isEdit ? undefined : (input.resolution ?? def?.resolution);
  let resolution = resIn !== undefined ? media.normalizeResolution(resIn, aspectRatio) : undefined;
  const fps = input.fps ?? def?.fps;
  if (fps !== undefined) sh.pos(fps, "video fps");
  if (input.seed !== undefined && !Number.isInteger(input.seed)) {
    throw new Error(`Invalid seed: ${input.seed}.`);
  }

  const outputPath = input.path?.trim();
  const maxIn = sh.pos(lim?.maxInputBytes ?? media.DEFAULT_MAX_INPUT_BYTES, "maxInputBytes");
  const maxOut = sh.pos(lim?.maxOutputBytes ?? media.DEFAULT_MAX_OUTPUT_BYTES, "maxOutputBytes");
  const intervalMs = config.poll?.intervalMs ?? 5_000;
  const timeoutMs = config.poll?.timeoutMs ?? 600_000;
  if (isAsync && (!Number.isFinite(intervalMs) || intervalMs < 0)) {
    throw new Error(`Invalid poll.intervalMs: ${intervalMs}.`);
  }
  if (isAsync) sh.pos(timeoutMs, "poll.timeoutMs");

  const storage = resolveConfiguredStorage(config.storage);
  if (!storage && !outputPath) throw new Error(NO_DEST);

  const hasLocal = [input.video, input.start, input.end, ...(input.references ?? [])].some(
    (e) => e !== undefined && !media.isUrlLike(e),
  );
  const sb =
    outputPath || hasLocal
      ? await sh.resolveSandbox(
          ctx,
          outputPath ? 'Writing to "path"' : "Reading local inputs",
          !outputPath && Boolean(storage?.get || storage?.getSignedUrl),
        )
      : undefined;

  const stagedKeys: string[] = [];
  let stagePrefix: string | undefined;
  const stage = async (entry: ResolvedMedia): Promise<string | null> => {
    if (!storage || !entry.data || !entry.mediaType) return null;
    const filename = `${entry.slot}${media.extensionForMediaType(entry.mediaType)}`;
    const stored = await storage.put({
      key: `${(stagePrefix ??= `inputs/${sh.day()}/${sh.uid("vid")}`)}/${filename}`,
      data: entry.data,
      mediaType: entry.mediaType,
      filename,
      ttlDays: 1,
      signal,
    });
    const rawUrl =
      stored.url && stored.visibility !== "private"
        ? stored.url
        : await sh.signSessionKey(storage, stored.key, signal);
    const safe = rawUrl
      ? await media.assertSafePublicUrl(rawUrl, { resolveDns: false }).catch(() => undefined)
      : undefined;
    if (!safe) {
      await sh.cleanupStoredKeys(storage, [stored.key]);
      return null;
    }
    stagedKeys.push(stored.key);
    return safe.href;
  };

  const isGateway = model.provider === "gateway" || typeof model.handleWebhookOption === "function";
  const maxStoredIn = Math.max(maxIn, maxOut);
  let totalInputBytes = 0;
  let inlineBytes = 0;
  let canStageInline = isAsync && isGateway && Boolean(storage);

  const load = async (
    raw: string,
    slot: string,
    allowed: readonly ("image" | "video" | "audio")[],
    frameType?: "first_frame" | "last_frame",
    defaultUrlType?: string,
  ): Promise<ResolvedMedia> => {
    const resolved = await sh.resolveSessionAssetInput(raw, {
      sessionId: ctx.session.id,
      storage,
      sandbox: sb?.sandbox,
      sandboxError: sb?.error,
      signal,
      allowed,
      mode: "video",
      urlMode: "forward",
      preferUrl: (isGateway && isAsync) || (slot === "video" && capabilities.usesXaiVideoUrlOption),
      slot,
      defaultUrlType,
      maxSandboxBytes: maxIn,
      maxStorageBytes: maxStoredIn,
      usedBytes: totalInputBytes,
    });
    if (resolved.kind === "url") {
      return {
        slot,
        url: resolved.url,
        ...(frameType && { frameType }),
        ...(resolved.mediaType && { mediaType: resolved.mediaType }),
        ...(resolved.dimensions && { dimensions: resolved.dimensions }),
      };
    }
    const dimensions =
      slot === "start" ? (probeImageDimensions(resolved.data) ?? resolved.dimensions) : undefined;
    totalInputBytes += resolved.data.byteLength;
    const entry: ResolvedMedia = {
      slot,
      data: resolved.data,
      mediaType: resolved.mediaType,
      ...(frameType && { frameType }),
      ...(dimensions && { dimensions }),
    };
    const promoteToUrl = async () =>
      (resolved.fromStorageKey
        ? await sh.signSessionKey(storage, resolved.fromStorageKey, signal)
        : null) ?? (await stage(entry));

    if (slot === "video" && capabilities.usesXaiVideoUrlOption) {
      const url = await promoteToUrl();
      if (!url) {
        throw new Error(
          `Model "${modelId}" requires public HTTPS storage, signed storage URLs, or an https:// URL.`,
        );
      }
      entry.url = url;
      entry.data = undefined;
      return entry;
    }
    const weight = resolved.data.byteLength * (frameType === "first_frame" ? 2 : 1);
    if (canStageInline && inlineBytes + weight > media.ASYNC_INLINE_INPUT_LIMIT_BYTES) {
      const url = await promoteToUrl();
      if (url) {
        entry.url = url;
        entry.data = undefined;
        return entry;
      }
      canStageInline = false;
    }
    inlineBytes += weight;
    return entry;
  };

  try {
    const videoEntry = input.video
      ? await load(input.video, "video", ["video"], undefined, "video/mp4")
      : undefined;
    const frames: ResolvedMedia[] = [];
    const startEntry = input.start
      ? await load(input.start, "start", ["image"], "first_frame")
      : undefined;
    if (startEntry) {
      frames.push(startEntry);
      if (
        resIn !== undefined &&
        (aspectRatio === undefined || aspectRatio === "adaptive") &&
        startEntry.dimensions
      ) {
        const orientation = media.orientationFromDimensions(startEntry.dimensions);
        if (orientation) resolution = media.normalizeResolution(resIn, aspectRatio, orientation);
      }
    }
    if (input.end) frames.push(await load(input.end, "end", ["image"], "last_frame"));
    const references: ResolvedMedia[] =
      videoEntry && !capabilities.usesXaiVideoUrlOption ? [videoEntry] : [];
    for (let i = 0; i < (input.references?.length ?? 0); i += 1) {
      references.push(await load(input.references![i], `ref-${i}`, ["image", "video", "audio"]));
    }

    const grokUrl = videoEntry && capabilities.usesXaiVideoUrlOption ? videoEntry.url : undefined;
    const xai = grokUrl
      ? {
          ...config.providerOptions?.xai,
          videoUrl: grokUrl,
          ...(isExtend && { mode: "extend-video" }),
        }
      : undefined;
    const callOptions: AiStartOpts = {
      model: toAiModel(model),
      prompt,
      n,
      duration,
      aspectRatio,
      resolution,
      generateAudio: input.audio ?? def?.audio,
      fps,
      seed: input.seed,
      maxRetries: 0,
      abortSignal: signal,
      headers: { "idempotency-key": createIdempotencyKey(ctx.session.id, ctx.callId) },
      frameImages: frames.length
        ? frames.map((f) => ({ image: f.url ?? f.data!, frameType: f.frameType ?? "first_frame" }))
        : undefined,
      inputReferences: references.length
        ? references.map((r) => ({
            data: r.url ?? r.data!,
            ...(r.mediaType && { mediaType: r.mediaType }),
          }))
        : undefined,
      providerOptions:
        config.providerOptions || xai
          ? ({ ...config.providerOptions, ...(xai && { xai }) } as AiStartOpts["providerOptions"])
          : undefined,
    };

    if (!isAsync) {
      const res = await generateVideo({
        ...callOptions,
        download: ({ url, abortSignal }) =>
          media.downloadVideoBytes(url.href, { maxBytes: maxOut, signal: abortSignal ?? signal }),
      });
      const assets: VideoAsset[] = res.videos.map((v) => ({
        type: "binary",
        data: v.uint8Array,
        mediaType: v.mediaType,
      }));
      for (let i = 0; i < res.uploadedVideos; i += 1) {
        assets.push({ type: "uploaded", mediaType: "video/mp4" });
      }
      if (!assets.length && hasModerationBlock(res.providerMetadata)) {
        throw new Error(
          "Video generation was blocked by content moderation and returned no videos. Revise the prompt or input media and try again.",
        );
      }
      const output = await finalizeVideos(assets, ctx, {
        modelId,
        storage,
        sandbox: sb?.sandbox,
        input,
        path: outputPath,
        maxOut,
        warnings: sh.formatWarnings(res.warnings),
        providerMetadata: res.providerMetadata,
      });
      await sh.cleanupStoredKeys(storage, stagedKeys);
      return { kind: "completed", output };
    }

    const canHook =
      config.webhook !== "never" &&
      typeof model.handleWebhookOption === "function" &&
      webhookUrlCandidate;
    const webhookUrl = canHook ? await resolvePublicWebhookUrl(webhookUrlCandidate) : undefined;
    const res = await startVideo({ ...callOptions, ...(webhookUrl && { webhookUrl }) });
    const job = sh.asRecord(sh.asRecord(sh.asRecord(res.providerMetadata)?.gateway)?.asyncJob);
    const [jobId, webhookSigningSecret] = [
      sh.readStr(job?.jobId),
      sh.readStr(job?.webhookSigningSecret),
    ];
    return {
      kind: "async",
      handle: {
        modelId,
        operation: res.operation,
        ...(jobId && { jobId }),
        ...(webhookSigningSecret && { webhookSigningSecret }),
        ...(stagedKeys.length > 0 && { stagedInputKeys: stagedKeys }),
        warnings: sh.formatWarnings(res.warnings),
      },
      useWebhook: Boolean(webhookUrl && webhookSigningSecret),
      intervalMs,
      timeoutMs,
    };
  } catch (error) {
    await sh.cleanupStoredKeys(storage, stagedKeys);
    throw error;
  }
}

export async function checkAndPersistToolVideoJob(
  config: t.VideoExtensionConfig,
  input: t.GenerateVideoToolInput,
  ctx: WorkflowStepToolContext,
  handle: t.VideoJobHandle,
): Promise<CheckAndPersistStepResult> {
  ctx.abortSignal.throwIfAborted();
  const { modelId, model } = resolveJobModel(config, handle.modelId);
  if (typeof model.doStatus !== "function") {
    throw new Error(`Model "${modelId}" does not support status checks.`);
  }
  const res = await getVideoStatus(toAiModel(model), {
    operation: handle.operation as Parameters<typeof getVideoStatus>[1]["operation"],
    abortSignal: ctx.abortSignal,
    maxRetries: 0,
  });
  if (res.status === "pending") {
    const progress = extractProgress(res.providerMetadata);
    return {
      status: "pending",
      warnings: sh.formatWarnings(res.warnings),
      ...(progress !== undefined && { progress }),
    };
  }
  if (res.status === "error") {
    const rawError = res.error?.trim() || "Video generation failed.";
    if (MODERATION_RE.test(rawError) || hasModerationBlock(res.providerMetadata)) {
      throw new Error(
        `Video generation was blocked by content moderation (${rawError}). Revise the prompt or input media and try again.`,
      );
    }
    throw new Error(rawError);
  }
  if (!res.videos.length && hasModerationBlock(res.providerMetadata)) {
    throw new Error(
      "Video generation was blocked by content moderation and returned no videos. Revise the prompt or input media and try again.",
    );
  }

  const outputPath = input.path?.trim();
  if (input.path !== undefined && !outputPath) {
    throw new Error('Input "path" must be a non-empty string.');
  }
  const storage = resolveConfiguredStorage(config.storage);
  const sandbox = outputPath
    ? (await sh.resolveSandbox(ctx, 'Writing to "path"', false)).sandbox
    : undefined;
  return {
    status: "completed",
    output: await finalizeVideos(res.videos, ctx, {
      modelId: handle.modelId,
      storage,
      sandbox,
      input,
      path: outputPath,
      jobId: handle.jobId,
      maxOut: config.limits?.maxOutputBytes ?? media.DEFAULT_MAX_OUTPUT_BYTES,
      warnings: [...new Set([...handle.warnings, ...sh.formatWarnings(res.warnings)])],
      providerMetadata: res.providerMetadata,
    }),
  };
}

export async function cancelToolVideoJob(
  config: t.VideoExtensionConfig,
  handle: t.VideoJobHandle,
  signal?: AbortSignal,
): Promise<void> {
  try {
    const { model } = resolveJobModel(config, handle.modelId);
    if (typeof model.doCancel !== "function") return;
    await model.doCancel({
      operation: handle.operation,
      abortSignal: signal ?? AbortSignal.timeout(15_000),
    });
  } catch {}
}

export function isTransientProviderError(error: unknown): boolean {
  if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
    return error.name === "TimeoutError";
  }
  let retryable: boolean | undefined;
  let code: string | undefined;
  const seen = new Set<unknown>();
  for (
    let cur: unknown = error;
    cur !== undefined && !seen.has(cur);
    cur = sh.asRecord(cur)?.cause ?? sh.asRecord(cur)?.lastError
  ) {
    seen.add(cur);
    const r = sh.asRecord(cur);
    if (!r) break;
    const st =
      typeof r.statusCode === "number"
        ? r.statusCode
        : typeof r.status === "number"
          ? r.status
          : NaN;
    if (Number.isFinite(st)) return st === 408 || st === 429 || st >= 500;
    if (retryable === undefined && typeof r.isRetryable === "boolean") retryable = r.isRetryable;
    if (!code && typeof r.code === "string") code = r.code;
  }
  return (
    retryable ??
    (Boolean(code && TRANSIENT_CODES.has(code)) ||
      (error instanceof TypeError && /\bfetch\b|network/i.test(error.message)))
  );
}

async function finalizeVideos(
  assets: readonly VideoAsset[],
  ctx: WorkflowStepToolContext,
  o: {
    modelId: string;
    storage?: VideoStorage;
    sandbox?: ManifestSandbox;
    input: t.GenerateVideoToolInput;
    path?: string;
    jobId?: string;
    maxOut: number;
    warnings: readonly string[];
    providerMetadata?: unknown;
  },
): Promise<t.GenerateVideoToolOutput> {
  const signal = ctx.abortSignal;
  const { storage, sandbox, path: sandboxPath, maxOut, input } = o;
  signal.throwIfAborted();
  if (!assets.length) throw new Error("The video model returned no videos.");
  if (sandboxPath && !sandbox) throw new Error('Cannot write video to "path" without a sandbox.');
  if (!storage && !sandboxPath) throw new Error(NO_DEST);

  const rawName = input.name?.trim() || undefined;
  const baseName = sh.pathBasename(sandboxPath);
  const slug =
    (rawName ? media.sanitizeMediaName(rawName) : undefined) ??
    (baseName ? media.sanitizeMediaName(baseName) : undefined);
  const title = rawName ?? slug;
  const safeMeta = sh.sanitizeProviderMetadata(o.providerMetadata);
  const { cost, usage, itemMeta } = await extractProviderSummary(o.providerMetadata, assets.length);

  const [baseId, dir] = [sh.uid("vid"), `${sessionVideoPrefix(ctx.session.id)}/${sh.day()}`];
  const storedKeys: string[] = [];
  const videos: t.GeneratedVideoItem[] = [];

  try {
    for (let i = 0; i < assets.length; i += 1) {
      signal.throwIfAborted();
      const video = assets[i];
      const metaForItem = itemMeta[i];
      if (video.type === "uploaded") {
        videos.push({
          ...(slug && { name: slug }),
          mediaType: sh.usableType(video.mediaType) ?? "video/mp4",
          bytes: 0,
          ...(metaForItem?.seed !== undefined && { seed: metaForItem.seed }),
          ...(metaForItem?.lastFrameUrl && { lastFrameUrl: metaForItem.lastFrameUrl }),
        });
        continue;
      }
      let bytes: Uint8Array;
      let dlType: string | undefined;
      if (video.type === "url") {
        ({ data: bytes, mediaType: dlType } = await media.downloadVideoBytes(video.url, {
          maxBytes: maxOut,
          signal,
        }));
      } else if (video.type === "base64") {
        const c = video.data.replace(/\s+/g, "");
        const est =
          Math.floor((c.length * 3) / 4) - (c.endsWith("==") ? 2 : c.endsWith("=") ? 1 : 0);
        if (est > maxOut) throw new Error(`Video (${est} bytes) exceeds ${maxOut} bytes.`);
        const buf = Buffer.from(c, "base64");
        bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
      } else {
        bytes = video.data;
      }
      if (!bytes.byteLength) throw new Error("The video model returned an empty video payload.");
      if (bytes.byteLength > maxOut) {
        throw new Error(`Video (${bytes.byteLength} bytes) exceeds ${maxOut} bytes.`);
      }
      const mediaType =
        media.detectMediaType(bytes) ??
        sh.usableType(video.mediaType) ??
        sh.usableType(dlType) ??
        "video/mp4";
      if (media.mediaKind(mediaType) !== "video") {
        throw new Error(`The video model returned non-video payload "${mediaType}".`);
      }
      const probed = probeVideoMetadata(bytes);
      const suffix = `${baseId}${i ? `-${i}` : ""}${media.extensionForMediaType(mediaType)}`;
      const filename = slug ? `${slug}-${suffix}` : suffix;
      const stored = storage
        ? await storage.put({
            key: `${dir}/${filename}`,
            data: bytes,
            mediaType,
            filename,
            metadata: {
              model: o.modelId,
              sessionId: ctx.session.id,
              ...(o.jobId && { jobId: o.jobId }),
              ...(slug && { name: slug }),
            },
            signal,
          })
        : undefined;
      if (stored) storedKeys.push(stored.key);
      const writtenPath = sandbox && sandboxPath ? media.videoPath(sandboxPath, i) : undefined;
      if (writtenPath) {
        await sandbox!.writeBinaryFile({ path: writtenPath, content: bytes, signal });
      }
      videos.push(
        sh.toArtifactItem(stored, mediaType, bytes.byteLength, {
          ...(slug && { name: slug }),
          ...(writtenPath && { path: writtenPath }),
          ...(probed.width !== undefined && { width: probed.width }),
          ...(probed.height !== undefined && { height: probed.height }),
          ...(probed.durationSeconds !== undefined && { durationSeconds: probed.durationSeconds }),
          ...(probed.hasAudio !== undefined && { hasAudio: probed.hasAudio }),
          ...(metaForItem?.seed !== undefined && { seed: metaForItem.seed }),
          ...(metaForItem?.lastFrameUrl && { lastFrameUrl: metaForItem.lastFrameUrl }),
        }),
      );
    }
  } catch (error) {
    await sh.cleanupStoredKeys(storage, storedKeys);
    throw error;
  }

  const trimmedPrompt = input.prompt.trim();
  const sourceId = input.video ? normalizeSessionManifestId(input.video) : undefined;
  const manifestInputs: SessionMediaAssetInput[] = videos.map(
    ({ storagePath: _sp, lastFrameUrl: _lf, ...v }) => ({
      ...v,
      kind: "video",
      ...(title && { title }),
      ...(trimmedPrompt && { prompt: trimmedPrompt }),
      model: o.modelId,
      ...(o.jobId && { jobId: o.jobId }),
      ...(sourceId && { sourceId }),
    }),
  );

  let recorded: readonly t.SessionMediaAsset[] = [];
  try {
    recorded = await recordSessionAssetsBestEffort(
      { sessionId: ctx.session.id, storage, sandbox, signal },
      manifestInputs,
    );
  } catch {
    if (signal.aborted) throw signal.reason;
  }

  return {
    status: "completed",
    model: o.modelId,
    ...(o.jobId && { jobId: o.jobId }),
    videos: videos.map((v, i) => (recorded[i]?.id ? { id: recorded[i].id, ...v } : v)),
    ...(o.warnings.length > 0 && { warnings: o.warnings }),
    ...(input.publish !== undefined && { publish: input.publish }),
    ...(title && { title }),
    ...(cost !== undefined && { cost }),
    ...(usage && { usage }),
    ...(safeMeta && { providerMetadata: safeMeta }),
  };
}

const toAiModel = (model: t.VideoModelLike): AiStartOpts["model"] => {
  const c: object = model;
  return c as AiStartOpts["model"];
};

const readNonNegNum = (v: unknown): number | undefined => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v.trim()) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : undefined;
};

const readInt = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isInteger(v) ? v : undefined;

function hasModerationBlock(meta: unknown, depth = 0): boolean {
  if (depth > 4 || typeof meta !== "object" || meta === null) return false;
  if (Array.isArray(meta)) return meta.some((item) => hasModerationBlock(item, depth + 1));
  const rec = sh.asRecord(meta);
  if (!rec) return false;
  if (
    rec.respectModeration === false ||
    rec.respect_moderation === false ||
    rec.moderationBlocked === true ||
    (typeof rec.status === "string" && /^moderated$/i.test(rec.status)) ||
    (typeof rec.raiMediaFilteredCount === "number" && rec.raiMediaFilteredCount > 0)
  ) {
    return true;
  }
  return Object.values(rec).some((val) => hasModerationBlock(val, depth + 1));
}

function extractProgress(meta: unknown, depth = 0): number | undefined {
  if (depth > 4 || typeof meta !== "object" || meta === null) return undefined;
  const rec = sh.asRecord(meta);
  if (!rec) return undefined;
  for (const key of ["progress", "progressPercent", "percent", "percentComplete"] as const) {
    if (!(key in rec)) continue;
    const raw = rec[key];
    let pct = key !== "progress";
    let num: number | undefined;
    if (typeof raw === "number" && Number.isFinite(raw)) {
      num = raw;
    } else if (typeof raw === "string" && raw.trim()) {
      const tr = raw.trim();
      if (tr.endsWith("%")) pct = true;
      const p = Number((tr.endsWith("%") ? tr.slice(0, -1) : tr).trim());
      if (Number.isFinite(p)) num = p;
    }
    if (num !== undefined && num >= 0) {
      if (pct) {
        if (num <= 100) return Math.min(1, num / 100);
      } else if (num <= 1) {
        return num;
      } else if (num <= 100) {
        return num / 100;
      }
    }
  }
  for (const val of Object.values(rec)) {
    const found = extractProgress(val, depth + 1);
    if (found !== undefined) return found;
  }
  return undefined;
}

async function extractProviderSummary(
  meta: unknown,
  count: number,
): Promise<{
  readonly cost?: number;
  readonly usage?: Readonly<Record<string, unknown>>;
  readonly itemMeta: readonly { readonly seed?: number; readonly lastFrameUrl?: string }[];
}> {
  const root = sh.asRecord(meta);
  if (!root) return { itemMeta: [] };

  const entries: Readonly<Record<string, unknown>>[] = [];
  const gw = sh.asRecord(root.gateway);
  if (gw) entries.push(gw);
  for (const [k, v] of Object.entries(root)) {
    if (k !== "gateway") {
      const r = sh.asRecord(v);
      if (r) entries.push(r);
    }
  }

  let cost: number | undefined;
  let usage: Readonly<Record<string, unknown>> | undefined;
  for (const entry of entries) {
    cost ??=
      readNonNegNum(entry.cost) ??
      readNonNegNum(entry.totalCost) ??
      readNonNegNum(entry.marketCost);
    usage ??= sh.sanitizeProviderMetadata(entry.usage);
  }

  const itemMeta: { seed?: number; lastFrameUrl?: string }[] = Array.from(
    { length: count },
    () => ({}),
  );
  for (let i = 0; i < count; i += 1) {
    let seed: number | undefined;
    let rawLastFrame: string | undefined;
    for (const entry of entries) {
      const vidRec = Array.isArray(entry.videos) ? sh.asRecord(entry.videos[i]) : undefined;
      seed ??= readInt(vidRec?.seed) ?? readInt(entry.seed);
      rawLastFrame ??=
        sh.readStr(vidRec?.lastFrameUrl) ??
        sh.readStr(vidRec?.last_frame_url) ??
        (count === 1 || i === 0
          ? (sh.readStr(entry.lastFrameUrl) ?? sh.readStr(entry.last_frame_url))
          : undefined);
    }
    if (seed !== undefined) itemMeta[i].seed = seed;
    if (rawLastFrame) {
      const safe = await media
        .assertSafePublicUrl(rawLastFrame, { resolveDns: false })
        .catch(() => undefined);
      if (safe) itemMeta[i].lastFrameUrl = safe.href;
    }
  }
  return { cost, usage, itemMeta };
}

async function resolvePublicWebhookUrl(candidate: string): Promise<string | undefined> {
  try {
    const parsed = await media.assertSafePublicUrl(candidate, { resolveDns: false });
    const prodHost =
      process.env.VERCEL_ENV === "production"
        ? process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim()
        : undefined;
    if (!prodHost) return parsed.href;
    const prodUrl = new URL(
      `${parsed.pathname}${parsed.search}`,
      prodHost.includes("://") ? prodHost : `https://${prodHost}`,
    );
    return (await media.assertSafePublicUrl(prodUrl.href, { resolveDns: false })).href;
  } catch {
    return undefined;
  }
}
