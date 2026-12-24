import { createGateway, gateway } from "ai";

import type {
  ImageModelLike,
  ListModelsToolOutput,
  VideoExtensionConfig,
  VideoModelFilterInput,
  VideoModelLike,
} from "./types.ts";

export const DEFAULT_VIDEO_MODEL = "spacexai/grok-imagine-video";
export const DEFAULT_IMAGE_MODEL = "spacexai/grok-imagine-image-2.0";

const MODEL_GUIDANCE: readonly [RegExp, string][] = [
  [
    /(?:^|\/)grok-imagine-video-1\.5(?:-lite)?(?:$|-)/i,
    "Resolutions: 480p, 720p, or 1080p. Text-to-video and `start` image-to-video only (no native video edit or extend).",
  ],
  [
    /(?:^|\/)grok-imagine-video(?:$|-)/i,
    "Resolutions: 480p or 720p only (do not pass 1080p). Duration: 1–15s for text/image-to-video, or 1–10s when passing `references` or `extend: true` (extends a 2–15s clip by 2–10s). Supports `start`, image `references` (up to 7), in-place `video` edits (omit duration, aspectRatio, and resolution), and `extend: true`; does not support `end` frame.",
  ],
  [
    /(?:^|\/)seedance-2\.5-flash(?:$|-)/i,
    "Resolutions: 480p or 720p only (do not pass 1080p). Duration: 4–30s (omitted on in-place edits). Supports `start`/`end` frames, image/video/audio `references`, in-place `video` edits, and `extend: true`.",
  ],
  [
    /(?:^|\/)seedance-2\.5(?:$|-)/i,
    "Resolutions: 480p, 720p, or 1080p. Duration: 4–30s (omitted on in-place edits). Supports `start`/`end` frames, image/video/audio `references`, in-place `video` edits, and `extend: true`.",
  ],
  [
    /(?:^|\/)seedance-2\.0(?:$|-)/i,
    "Resolutions: 480p, 720p, or 1080p. Supports `start`/`end` frames and image/video/audio `references`.",
  ],
  [
    /(?:^|\/)veo-3\.1.*lite/i,
    "Resolutions: 720p or 1080p. Aspect ratios: 16:9 or 9:16 only. Durations: 4, 6, or 8s only. Text-to-video only (no native video edit or extend).",
  ],
  [
    /(?:^|\/)veo-/i,
    "Resolutions: 720p, 1080p, or 4k. Aspect ratios: 16:9 or 9:16 only. Durations: 4, 6, or 8s (8s when passing `references`). Supports `start`/`end` frames and up to 3 JPG/PNG image `references` (do not combine `references` with `start`/`end`); does not support `video` edit or extend.",
  ],
  [
    /(?:^|\/)kling-v(?:3\.0|2\.6|2\.5).*motion-control/i,
    "Motion-control video generation: pass a motion reference video in `references` (or `video`) along with a `start` frame or subject reference.",
  ],
  [
    /(?:^|\/)kling-v(?:3\.0|2\.6|2\.5).*i2v/i,
    "Image-to-video model: pass a `start` frame image (and optional `end` frame where supported).",
  ],
  [
    /(?:^|\/)kling-v(?:3\.0|2\.6|2\.5).*t2v/i,
    "Text-to-video model; use an `i2v` or `motion-control` variant for `start` frames or motion reference videos.",
  ],
  [
    /(?:^|\/)kling-v(?:3\.0|2\.6|2\.5)/i,
    "Kling video model (`motion-control` variants accept motion reference videos, `i2v` takes a `start` frame, `t2v` is text-to-video).",
  ],
  [
    /(?:^|\/)minimax-h3(?:$|-)/i,
    "Text-to-video and `start`/`end` frame image-to-video generation with synchronized audio.",
  ],
  [
    /(?:^|\/)flux-3-video/i,
    "Duration: 5–20s. Supports `start`/`end` frames and `extend: true`; do not combine `video` with `start`, `end`, or `references`.",
  ],
  [
    /(?:^|\/)wan-v(?:3\.0|2\.\d+)/i,
    "Resolutions: 720p or 1080p. Supports `start`/`end` frames and image/video/audio `references`.",
  ],
  [
    /^topaz\//i,
    "Video upscaling and enhancement model: pass the source clip in `video` to upscale or enhance it.",
  ],
  [/^heygen\//i, "Avatar and presenter video generation model."],
];

export interface ConfiguredModelEntry {
  readonly alias?: string;
  readonly modelId: string;
  readonly input: string | VideoModelLike;
}

export const guidanceForModel = (modelId: string): string | undefined =>
  MODEL_GUIDANCE.find(([re]) => re.test(modelId))?.[1];

const hasBaseModelFields = (v: unknown): v is object => {
  if (typeof v !== "object" || v === null) return false;
  const [spec, prov, id] = [
    Reflect.get(v, "specificationVersion"),
    Reflect.get(v, "provider"),
    Reflect.get(v, "modelId"),
  ];
  return (
    (spec === "v4" || spec === "v3") &&
    typeof prov === "string" &&
    Boolean(prov.trim()) &&
    typeof id === "string" &&
    Boolean(id.trim())
  );
};

export function isVideoModelLike(v: unknown): v is VideoModelLike {
  return (
    hasBaseModelFields(v) &&
    (typeof Reflect.get(v, "doGenerate") === "function" ||
      (typeof Reflect.get(v, "doStart") === "function" &&
        typeof Reflect.get(v, "doStatus") === "function"))
  );
}

export function isImageModelLike(v: unknown): v is ImageModelLike {
  return hasBaseModelFields(v) && typeof Reflect.get(v, "doGenerate") === "function";
}

const idOf = (x: string | VideoModelLike): string => {
  if (typeof x === "string") {
    if (!x.trim()) throw new Error("Video model ID must be a non-empty string.");
    return x.trim();
  }
  if (!isVideoModelLike(x)) {
    throw new Error("Configured video model must be a model ID or v4/v3 VideoModel.");
  }
  return x.modelId;
};

const safeIdOf = (x: string | VideoModelLike): string | undefined =>
  typeof x === "string" ? x.trim() || undefined : isVideoModelLike(x) ? x.modelId : undefined;

function extraModelEntries(
  models: VideoExtensionConfig["models"],
  strict: boolean,
): ConfiguredModelEntry[] {
  if (!models) return [];
  const entries: ConfiguredModelEntry[] = [];
  if (Array.isArray(models)) {
    for (const item of models) {
      const modelId = strict ? idOf(item) : safeIdOf(item);
      if (modelId) entries.push({ modelId, input: item });
    }
    return entries;
  }
  for (const [rawAlias, item] of Object.entries(models)) {
    const alias = rawAlias.trim();
    const modelId = alias ? (strict ? idOf(item) : safeIdOf(item)) : undefined;
    if (alias && modelId) entries.push({ alias, modelId, input: item });
  }
  return entries;
}

export function getConfiguredModelEntries(
  models: VideoExtensionConfig["models"],
): readonly ConfiguredModelEntry[] {
  return extraModelEntries(models, false);
}

const normalizeComplianceFilter = (
  value: boolean | "all" | "some" | undefined,
): "all" | "some" | undefined =>
  value === true || value === "all" ? "all" : value === "some" ? "some" : undefined;

export function summarizeModelFilter(
  filter: VideoModelFilterInput | undefined,
): ListModelsToolOutput["filteredBy"] {
  if (filter === undefined) return undefined;
  if (typeof filter === "function") return { customFilter: true };
  const zdr = normalizeComplianceFilter(filter.zdr);
  const noTraining = normalizeComplianceFilter(filter.noTraining);
  const providers =
    filter.providers !== undefined
      ? filter.providers.map((p) => p.trim()).filter(Boolean)
      : undefined;
  const excludeProviders =
    filter.excludeProviders && filter.excludeProviders.length > 0
      ? filter.excludeProviders.map((p) => p.trim()).filter(Boolean)
      : undefined;
  const customFilter = typeof filter.filter === "function" ? true : undefined;
  const summary: {
    zdr?: "all" | "some";
    noTraining?: "all" | "some";
    providers?: readonly string[];
    excludeProviders?: readonly string[];
    customFilter?: boolean;
  } = {
    ...(zdr !== undefined && { zdr }),
    ...(noTraining !== undefined && { noTraining }),
    ...(providers !== undefined && { providers }),
    ...(excludeProviders && excludeProviders.length > 0 && { excludeProviders }),
    ...(customFilter && { customFilter }),
  };
  return Object.keys(summary).length > 0 ? summary : undefined;
}

export function hasActiveModelFilter(filter: VideoModelFilterInput | undefined): boolean {
  return summarizeModelFilter(filter) !== undefined;
}

export function describeDefaultModel(config: VideoExtensionConfig): string {
  return safeIdOf(config.model ?? DEFAULT_VIDEO_MODEL) ?? DEFAULT_VIDEO_MODEL;
}

export function describeRequestedModel(
  config: VideoExtensionConfig,
  requestedModel?: string,
): string {
  const trimmed = requestedModel?.trim();
  if (!trimmed) return describeDefaultModel(config);
  const entries = extraModelEntries(config.models, false);
  const byAlias = entries.find((e) => e.alias === trimmed);
  if (byAlias) return byAlias.modelId;
  const defId = describeDefaultModel(config);
  if (defId === trimmed) return defId;
  return entries.find((e) => e.modelId === trimmed)?.modelId ?? trimmed;
}

export function describeImageModel(config: VideoExtensionConfig): string | undefined {
  if (config.imageModel === false) return undefined;
  const input = config.imageModel ?? DEFAULT_IMAGE_MODEL;
  if (typeof input === "string") return input.trim() || DEFAULT_IMAGE_MODEL;
  return isImageModelLike(input)
    ? input.modelId.trim() || DEFAULT_IMAGE_MODEL
    : DEFAULT_IMAGE_MODEL;
}

export function formatConfiguredModelGuidance(config: VideoExtensionConfig): string {
  const modelId = describeDefaultModel(config);
  const lines = ["## Active video model", "", `Active model: \`${modelId}\`.`];
  const note = guidanceForModel(modelId);
  if (note) lines.push(`- ${note}`);

  const extras = extraModelEntries(config.models, false);
  if (extras.length > 0) {
    const listed: string[] = [];
    const seen = new Set<string>([modelId]);
    for (const entry of extras) {
      if (!entry.alias) {
        if (seen.has(entry.modelId)) continue;
        seen.add(entry.modelId);
      }
      const entryNote = guidanceForModel(entry.modelId);
      const label = entry.alias
        ? `\`${entry.alias}\` (\`${entry.modelId}\`)`
        : `\`${entry.modelId}\``;
      listed.push(entryNote ? `  - ${label}: ${entryNote}` : `  - ${label}`);
    }
    if (listed.length) lines.push("- Available models / presets (select with `model`):", ...listed);
  }

  const imageModel = describeImageModel(config);
  lines.push(
    imageModel
      ? `- Active \`keyframe\` image model: \`${imageModel}\`.`
      : "- Keyframe image generation (`keyframe` tool) is disabled (`imageModel: false`).",
  );

  const filterSummary = summarizeModelFilter(config.modelFilter);
  if (filterSummary) {
    const parts = [
      filterSummary.zdr !== undefined && `zdr=${filterSummary.zdr}`,
      filterSummary.noTraining !== undefined && `noTraining=${filterSummary.noTraining}`,
      filterSummary.providers !== undefined && `providers=${filterSummary.providers.join(",")}`,
      filterSummary.excludeProviders !== undefined &&
        `excludeProviders=${filterSummary.excludeProviders.join(",")}`,
      filterSummary.customFilter && "customFilter=true",
    ].filter(Boolean) as string[];
    lines.push(
      `- Active modelFilter: ${parts.join(", ")} (call \`models\` to list permitted video and image models).`,
    );
  } else {
    lines.push(
      "- Call `models` to discover additional video and keyframe image models, live capabilities, and pricing.",
    );
  }

  const defs = [
    config.defaults?.duration !== undefined && `duration=${config.defaults.duration}s`,
    config.defaults?.aspectRatio && `aspectRatio=${config.defaults.aspectRatio}`,
    config.defaults?.resolution && `resolution=${config.defaults.resolution}`,
    config.defaults?.audio !== undefined && `audio=${config.defaults.audio}`,
    config.defaults?.fps !== undefined && `fps=${config.defaults.fps}`,
  ].filter(Boolean) as string[];
  if (defs.length) lines.push(`- Configured defaults: ${defs.join(", ")}.`);

  const caps = [
    config.limits?.maxDurationSeconds !== undefined &&
      `max duration ${config.limits.maxDurationSeconds}s`,
    config.limits?.maxVideosPerCall !== undefined &&
      `max ${config.limits.maxVideosPerCall} video(s) per call`,
  ].filter(Boolean) as string[];
  if (caps.length) lines.push(`- Configured limits: ${caps.join(", ")}.`);

  return lines.join("\n");
}

export function resolveConfiguredModel(config: VideoExtensionConfig) {
  return resolveGatewayModel(
    "video",
    config.model ?? DEFAULT_VIDEO_MODEL,
    config.gateway,
    isVideoModelLike,
  );
}

export function resolveVideoModelForCall(config: VideoExtensionConfig, requestedModel?: string) {
  if (requestedModel === undefined) return resolveConfiguredModel(config);
  const trimmed = requestedModel.trim();
  if (!trimmed) throw new Error("Video model must be a non-empty string.");

  const defaultInput = config.model ?? DEFAULT_VIDEO_MODEL;
  const defaultId = idOf(defaultInput);
  const extras = extraModelEntries(config.models, true);
  const matched =
    extras.find((e) => e.alias === trimmed)?.input ??
    (defaultId === trimmed ? defaultInput : extras.find((e) => e.modelId === trimmed)?.input) ??
    trimmed;
  return resolveGatewayModel("video", matched, config.gateway, isVideoModelLike);
}

export function resolveJobModel(config: VideoExtensionConfig, modelId: string) {
  const trimmed = modelId.trim();
  if (!trimmed) throw new Error("Video model must be a non-empty string.");
  const configured = config.model;
  if (configured !== undefined && idOf(configured) === trimmed) {
    return resolveGatewayModel("video", configured, config.gateway, isVideoModelLike);
  }
  const extras = extraModelEntries(config.models, true);
  const matched =
    extras.find((e) => e.modelId === trimmed && typeof e.input !== "string")?.input ??
    extras.find((e) => e.modelId === trimmed)?.input ??
    trimmed;
  return resolveGatewayModel("video", matched, config.gateway, isVideoModelLike);
}

export function resolveConfiguredImageModel(
  config: VideoExtensionConfig,
  requestedModel?: string,
): {
  readonly modelId: string;
  readonly model: ImageModelLike;
  readonly isCustomInstance: boolean;
} {
  if (config.imageModel === false) {
    throw new Error("Keyframe image generation is disabled by configuration (imageModel: false).");
  }
  if (requestedModel !== undefined) {
    const trimmed = requestedModel.trim();
    if (!trimmed) throw new Error("Image model ID must be a non-empty string.");
    const cfg = config.imageModel;
    if (
      cfg !== undefined &&
      typeof cfg !== "string" &&
      isImageModelLike(cfg) &&
      cfg.modelId === trimmed
    ) {
      return { modelId: cfg.modelId, model: cfg, isCustomInstance: true };
    }
    return resolveGatewayModel("image", trimmed, config.gateway, isImageModelLike);
  }
  return resolveGatewayModel(
    "image",
    config.imageModel ?? DEFAULT_IMAGE_MODEL,
    config.gateway,
    isImageModelLike,
  );
}

function resolveGatewayModel<T extends { readonly modelId: string }>(
  kind: "video" | "image",
  input: string | T,
  gwOpts: VideoExtensionConfig["gateway"],
  guard: (v: unknown) => v is T,
): { readonly modelId: string; readonly model: T; readonly isCustomInstance: boolean } {
  const cap = kind === "video" ? "Video" : "Image";
  const method = kind === "video" ? "videoModel" : "imageModel";
  if (typeof input !== "string") {
    if (!guard(input)) {
      throw new Error(`Configured ${kind} model must be a model ID or v4/v3 ${cap}Model.`);
    }
    return { modelId: input.modelId, model: input, isCustomInstance: true };
  }
  const id = input.trim();
  if (!id) throw new Error(`${cap} model ID must be a non-empty string.`);

  const check = (
    resolved: unknown,
    source?: string,
  ): { readonly modelId: string; readonly model: T; readonly isCustomInstance: boolean } => {
    if (!guard(resolved)) {
      throw new Error(
        source
          ? `${source} returned an invalid ${kind} model.`
          : `Resolved ${kind} model "${id}" is not a valid v4/v3 ${kind} model.`,
      );
    }
    return { modelId: resolved.modelId, model: resolved, isCustomInstance: false };
  };

  const callGateway = (provider: typeof gateway) =>
    method === "imageModel" ? provider.imageModel(id) : provider.videoModel(id);

  if (gwOpts) {
    const gw = {
      ...(gwOpts.apiKey !== undefined && { apiKey: gwOpts.apiKey }),
      ...(gwOpts.baseURL !== undefined && { baseURL: gwOpts.baseURL }),
      ...(gwOpts.headers !== undefined && { headers: { ...gwOpts.headers } }),
    };
    if (Object.keys(gw).length) return check(callGateway(createGateway(gw)));
  }
  const provider = Reflect.get(globalThis, "AI_SDK_DEFAULT_PROVIDER");
  const fn =
    (typeof provider === "object" || typeof provider === "function") && provider !== null
      ? Reflect.get(provider, method)
      : undefined;
  if (typeof fn === "function") {
    return check(Reflect.apply(fn, provider, [id]), `AI_SDK_DEFAULT_PROVIDER.${method}("${id}")`);
  }
  return check(callGateway(gateway));
}
