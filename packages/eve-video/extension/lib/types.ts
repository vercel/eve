import type extension from "../extension.ts";
import type { VideoStorageVisibility } from "./storage/types.ts";

/** Structural interface for an AI SDK v4 or v3 video generation model. */
export interface VideoModelLike {
  /** Video model specification version implemented by the provider. */
  readonly specificationVersion: "v4" | "v3";
  /** Provider identifier reported by the model. */
  readonly provider: string;
  /** Provider-specific model identifier. */
  readonly modelId: string;
  /** Maximum number of videos the model can generate in a single call. */
  readonly maxVideosPerCall?:
    | number
    | ((options: {
        readonly modelId: string;
      }) => PromiseLike<number | undefined> | number | undefined);
  /** Generates videos in a single call when supported by the provider. */
  doGenerate?(options: Readonly<Record<string, unknown>>): PromiseLike<unknown>;
  /** Optional hook present on models that support native terminal webhook notifications. */
  handleWebhookOption?(options: Readonly<Record<string, unknown>>): PromiseLike<unknown>;
  /** Starts an asynchronous video generation job and returns an operation handle. */
  doStart?(options: Readonly<Record<string, unknown>>): PromiseLike<unknown>;
  /** Checks the status of a previously started asynchronous video generation job. */
  doStatus?(options: {
    readonly operation: unknown;
    readonly abortSignal?: AbortSignal;
    readonly headers?: Readonly<Record<string, string | undefined>>;
  }): PromiseLike<unknown>;
  /** Cancels an in-flight asynchronous video generation job when supported by the provider. */
  doCancel?(options: {
    readonly operation: unknown;
    readonly abortSignal?: AbortSignal;
    readonly headers?: Readonly<Record<string, string | undefined>>;
  }): PromiseLike<unknown>;
}

/** Structural interface for an AI SDK v4 or v3 image generation model. */
export interface ImageModelLike {
  /** Image model specification version implemented by the provider. */
  readonly specificationVersion: "v4" | "v3";
  /** Provider identifier reported by the model. */
  readonly provider: string;
  /** Provider-specific model identifier. */
  readonly modelId: string;
  /** Maximum number of images the model can generate in a single call. */
  readonly maxImagesPerCall?:
    | number
    | ((options: {
        readonly modelId: string;
      }) => PromiseLike<number | undefined> | number | undefined);
  /** Generates images in a single call. */
  doGenerate(options: Readonly<Record<string, unknown>>): PromiseLike<unknown>;
}

/** Optional video model presets or custom model instances configured as a list or alias map. */
export type VideoModelsConfig =
  | readonly (string | VideoModelLike)[]
  | Readonly<Record<string, string | VideoModelLike>>;

/** Input parameters accepted by the video `generate` tool. */
export interface GenerateVideoToolInput {
  /** Text description of the video to generate, or the edit or continuation to apply to `video`. */
  readonly prompt: string;
  /** Optional existing video to edit or extend (an `https://` URL, a take ID, a `storageKey`, or a sandbox path). Cannot be combined with `start` or `end`. */
  readonly video?: string;
  /** Continue from `video`'s last frame instead of editing it in place. Requires `video`. */
  readonly extend?: boolean;
  /** Optional starting frame image as an HTTPS URL, keyframe ID, storage key, or sandbox file path. */
  readonly start?: string;
  /** Optional ending frame image as an HTTPS URL, keyframe ID, storage key, or sandbox file path. */
  readonly end?: string;
  /** Optional reference images, videos, or audio clips as HTTPS URLs, manifest IDs, storage keys, or sandbox file paths. */
  readonly references?: readonly string[];
  /** Requested video duration in seconds. */
  readonly duration?: number;
  /** Requested aspect ratio such as `"16:9"`, `"9:16"`, or `"auto"`. */
  readonly aspectRatio?: string;
  /** Requested output resolution such as `"720p"`, `"1080p"`, or `"1280x720"`. */
  readonly resolution?: string;
  /** Whether to generate audio alongside the video. */
  readonly audio?: boolean;
  /** Number of video variations to generate. */
  readonly n?: number;
  /** Target frame rate in frames per second. */
  readonly fps?: number;
  /** Deterministic seed for reproducible generation when supported by the model. */
  readonly seed?: number;
  /** Optional sandbox path where the generated video should be written. */
  readonly path?: string;
  /** Optional video model ID or configured preset alias overriding the default model for this call. */
  readonly model?: string;
  /** Optional human-readable name used to label and slugify the generated video file. */
  readonly name?: string;
  /** Whether the generated video should be published immediately to downstream channels. */
  readonly publish?: boolean;
}

/** Metadata and locations for a single generated or published video artifact. */
export interface GeneratedVideoItem {
  /** Session-scoped manifest identifier (such as `"take-01"` or `"cut-01"`), when recorded. */
  readonly id?: string;
  /** Optional human-readable slug or label for the video artifact. */
  readonly name?: string;
  /** Public or accessible URL for the stored video, when available. */
  readonly url?: string;
  /** Direct download URL for the stored video, when provided by storage. */
  readonly downloadUrl?: string;
  /** Storage key identifying the persisted video in backing storage, when stored. */
  readonly storageKey?: string;
  /** Local filesystem path inside backing storage, when persisted via local disk storage. */
  readonly storagePath?: string;
  /** Sandbox file path where the video was written, when requested. */
  readonly path?: string;
  /** MIME media type of the video (such as `"video/mp4"`). */
  readonly mediaType: string;
  /** Size of the video artifact in bytes. */
  readonly bytes: number;
  /** Probed video frame width in pixels, when known. */
  readonly width?: number;
  /** Probed video frame height in pixels, when known. */
  readonly height?: number;
  /** Probed video duration in seconds, when known. */
  readonly durationSeconds?: number;
  /** Whether the video container includes an audio track, when known. */
  readonly hasAudio?: boolean;
  /** Deterministic seed associated with this video, when known. */
  readonly seed?: number;
  /** Accessible URL for an extracted last-frame still image, when available. */
  readonly lastFrameUrl?: string;
  /** Access visibility of the stored video, when applicable. */
  readonly visibility?: VideoStorageVisibility;
  /** ISO 8601 timestamp indicating when the stored video expires, when set. */
  readonly expiresAt?: string;
}

/** Progress update yielded while an asynchronous video generation job is running. */
export interface GenerateVideoToolProgress {
  /** Status indicating video generation is still in progress. */
  readonly status: "generating";
  /** Video model identifier running the job. */
  readonly model: string;
  /** Provider-assigned asynchronous job identifier, when available. */
  readonly jobId?: string;
  /** Whole seconds elapsed since the job was submitted. */
  readonly elapsedSeconds: number;
  /** Number of status checks performed so far. */
  readonly attempt: number;
  /** Completion progress reported by the provider, when available. */
  readonly progress?: number;
}

/** Final output returned by the video `generate` tool after completion. */
export interface GenerateVideoToolOutput {
  /** Terminal status indicating video generation completed. */
  readonly status: "completed";
  /** Video model identifier that produced the videos. */
  readonly model: string;
  /** Provider-assigned asynchronous job identifier, when generated asynchronously. */
  readonly jobId?: string;
  /** Generated video artifacts persisted to storage and/or sandbox. */
  readonly videos: readonly GeneratedVideoItem[];
  /** Non-fatal provider or validation warnings collected during generation. */
  readonly warnings?: readonly string[];
  /** Whether the generated result should be delivered immediately to channels such as Slack. */
  readonly publish?: boolean;
  /** Optional human-readable title for the generated video result. */
  readonly title?: string;
  /** Estimated or provider-reported cost of the generation call in USD, when available. */
  readonly cost?: number;
  /** Provider-reported usage metrics for the generation call, when available. */
  readonly usage?: Readonly<Record<string, unknown>>;
  /** Provider-specific metadata returned with the completed generation job. */
  readonly providerMetadata?: Readonly<Record<string, unknown>>;
}

/** Input parameters accepted by the keyframe image generation tool. */
export interface GenerateKeyframeToolInput {
  /** Text description of the still keyframe image to generate. */
  readonly prompt: string;
  /** Requested aspect ratio such as `"16:9"`, `"9:16"`, or `"1:1"`. */
  readonly aspectRatio?: string;
  /** Explicit pixel dimensions such as `"1280x720"`, when supported by the image model. */
  readonly size?: string;
  /** Optional reference images as HTTPS URLs, manifest IDs, storage keys, or sandbox paths. */
  readonly references?: readonly string[];
  /** Number of keyframe variations to generate. */
  readonly n?: number;
  /** Deterministic seed for reproducible keyframe generation when supported. */
  readonly seed?: number;
  /** Optional image model ID overriding the configured keyframe model. */
  readonly model?: string;
  /** Optional human-readable name used to label and slugify the keyframe file. */
  readonly name?: string;
  /** Optional sandbox path where the generated keyframe image should be written. */
  readonly path?: string;
  /** Whether the generated keyframe should be shared immediately to downstream channels such as Slack. */
  readonly publish?: boolean;
}

/** Metadata and locations for a single generated keyframe image artifact. */
export interface GeneratedKeyframeItem {
  /** Session-scoped manifest identifier (such as `"kf-01"`), when recorded. */
  readonly id?: string;
  /** Optional human-readable slug or label for the keyframe image. */
  readonly name?: string;
  /** Public or accessible URL for the stored keyframe image, when available. */
  readonly url?: string;
  /** Direct download URL for the stored keyframe image, when provided by storage. */
  readonly downloadUrl?: string;
  /** Storage key identifying the persisted keyframe image in backing storage, when stored. */
  readonly storageKey?: string;
  /** Local filesystem path inside backing storage, when persisted via local disk storage. */
  readonly storagePath?: string;
  /** Sandbox file path where the keyframe image was written, when requested. */
  readonly path?: string;
  /** MIME media type of the keyframe image (such as `"image/png"`). */
  readonly mediaType: string;
  /** Size of the keyframe image in bytes. */
  readonly bytes: number;
  /** Probed image width in pixels, when known. */
  readonly width?: number;
  /** Probed image height in pixels, when known. */
  readonly height?: number;
  /** Access visibility of the stored keyframe image, when applicable. */
  readonly visibility?: VideoStorageVisibility;
  /** ISO 8601 timestamp indicating when the stored keyframe image expires, when set. */
  readonly expiresAt?: string;
}

/** Output returned by the keyframe image generation tool. */
export interface GenerateKeyframeToolOutput {
  /** Terminal status indicating keyframe generation completed. */
  readonly status: "completed";
  /** Image model identifier that produced the keyframes. */
  readonly model: string;
  /** Generated keyframe image artifacts. */
  readonly keyframes: readonly GeneratedKeyframeItem[];
  /** Non-fatal provider or validation warnings collected during generation. */
  readonly warnings?: readonly string[];
  /** Whether the generated keyframes should be shared to downstream channels such as Slack. */
  readonly publish?: boolean;
  /** Provider-specific metadata returned by the image model. */
  readonly providerMetadata?: Readonly<Record<string, unknown>>;
}

/** Input parameters accepted by the video inspection tool. */
export interface InspectVideoToolInput {
  /** Video to inspect (an `https://` URL, a session take ID, a `storageKey`, or a sandbox path). */
  readonly video: string;
  /** Number of evenly spaced still frames to extract when sandbox `ffmpeg` is available. */
  readonly frames?: number;
  /** Explicit timestamps in seconds to extract as still frames. */
  readonly timestamps?: readonly number[];
  /** Whether to extract the video's final frame for visual inspection or continuation chaining. */
  readonly lastFrame?: boolean;
  /** Optional sandbox directory where extracted frames should be saved. */
  readonly outputDir?: string;
}

/** Metadata and location for a single frame extracted during video inspection. */
export interface InspectedFrameItem {
  /** Timestamp in seconds within the video where this frame was sampled. */
  readonly timestampSeconds: number;
  /** Sandbox file path where the extracted frame image was written, when saved locally. */
  readonly path?: string;
  /** Storage key where the extracted frame image was saved, when stored externally. */
  readonly storageKey?: string;
  /** Accessible URL for the extracted frame image, when available. */
  readonly url?: string;
  /** MIME media type of the extracted frame image. */
  readonly mediaType: string;
  /** Size of the extracted frame image in bytes. */
  readonly bytes: number;
  /** Probed frame image width in pixels, when known. */
  readonly width?: number;
  /** Probed frame image height in pixels, when known. */
  readonly height?: number;
}

/** Output returned by the video inspection tool. */
export interface InspectVideoToolOutput {
  /** Normalized source reference that was inspected. */
  readonly video: string;
  /** Session manifest identifier matched for the inspected video, when available. */
  readonly id?: string;
  /** Storage key of the inspected video, when resolved from backing storage. */
  readonly storageKey?: string;
  /** Detected or declared MIME media type of the inspected video. */
  readonly mediaType: string;
  /** Size of the inspected video in bytes. */
  readonly bytes: number;
  /** Probed video frame width in pixels, when known. */
  readonly width?: number;
  /** Probed video frame height in pixels, when known. */
  readonly height?: number;
  /** Probed video duration in seconds, when known. */
  readonly durationSeconds?: number;
  /** Whether the inspected video contains an audio track, when known. */
  readonly hasAudio?: boolean;
  /** Probed video codec identifier, when known. */
  readonly videoCodec?: string;
  /** Probed audio codec identifier, when known. */
  readonly audioCodec?: string;
  /** Extracted still frames, when frame extraction was requested. */
  readonly frames?: readonly InspectedFrameItem[];
  /** Tiled visual contact sheet combining extracted frames, when generated. */
  readonly contactSheet?: InspectedFrameItem;
  /** Non-fatal inspection warnings collected while probing or extracting frames. */
  readonly warnings?: readonly string[];
}

/** Input parameters accepted by the video publish tool. */
export interface PublishVideoToolInput {
  /** Video to publish (a session take ID, a `storageKey`, or a sandbox path). */
  readonly video: string;
  /** Optional human-readable title for the published video. */
  readonly title?: string;
  /** Optional human-readable slug used when persisting or naming the published cut. */
  readonly name?: string;
  /** Optional caption accompanying the published video. */
  readonly caption?: string;
}

/** Output returned by the video publish tool. */
export interface PublishVideoToolOutput {
  /** Terminal status indicating the video was published. */
  readonly status: "published";
  /** Delivery marker indicating channel renderers should upload or display this video. */
  readonly publish: true;
  /** Session manifest identifier (such as `"cut-01"`) assigned to the published cut, when recorded. */
  readonly id?: string;
  /** Source take identifier (such as `"take-02"`) when published from an existing session take. */
  readonly sourceId?: string;
  /** Human-readable title for the published video, when provided. */
  readonly title?: string;
  /** Accompanying caption for the published video, when provided. */
  readonly caption?: string;
  /** Published video artifact items ready for channel delivery. */
  readonly videos: readonly GeneratedVideoItem[];
}

/** Category of a media artifact tracked in a session manifest. */
export type SessionMediaAssetKind = "video" | "keyframe" | "published";

/** Compaction-proof record of a video, keyframe, or published cut created in an agent session. */
export interface SessionMediaAsset {
  /** Session-scoped short identifier such as `"take-01"`, `"kf-01"`, or `"cut-01"`. */
  readonly id: string;
  /** Category of the media asset. */
  readonly kind: SessionMediaAssetKind;
  /** ISO 8601 timestamp when the asset was recorded. */
  readonly createdAt: string;
  /** MIME media type of the asset. */
  readonly mediaType: string;
  /** Size of the asset in bytes, when known. */
  readonly bytes?: number;
  /** Storage key where the asset is stored, when persisted externally. */
  readonly storageKey?: string;
  /** Public or accessible URL for the asset, when available. */
  readonly url?: string;
  /** Direct download URL for the asset, when provided by storage. */
  readonly downloadUrl?: string;
  /** Sandbox file path where the asset was saved, when stored in sandbox. */
  readonly path?: string;
  /** Optional human-readable slug or label for the asset. */
  readonly name?: string;
  /** Optional display title for the asset. */
  readonly title?: string;
  /** Prompt used to generate the asset, when applicable. */
  readonly prompt?: string;
  /** Model identifier that produced the asset, when applicable. */
  readonly model?: string;
  /** Provider asynchronous job identifier, when generated asynchronously. */
  readonly jobId?: string;
  /** Probed frame or image width in pixels, when known. */
  readonly width?: number;
  /** Probed frame or image height in pixels, when known. */
  readonly height?: number;
  /** Probed video duration in seconds, when known. */
  readonly durationSeconds?: number;
  /** Whether a video asset contains an audio track, when known. */
  readonly hasAudio?: boolean;
  /** Deterministic seed associated with this asset, when known. */
  readonly seed?: number;
  /** Access visibility of the stored asset, when applicable. */
  readonly visibility?: VideoStorageVisibility;
  /** ISO 8601 expiration timestamp for the stored asset, when set. */
  readonly expiresAt?: string;
  /** Parent asset identifier when derived from an earlier take or keyframe. */
  readonly sourceId?: string;
}

/** Input parameters accepted by the session media listing tool. */
export interface ListVideosToolInput {
  /** Filter listed assets by category (`"video"`, `"keyframe"`, `"published"`, or `"all"`). */
  readonly kind?: SessionMediaAssetKind | "all";
  /** Maximum number of recent assets to return. */
  readonly limit?: number;
}

/** Output returned by the session media listing tool. */
export interface ListVideosToolOutput {
  /** Matching session media assets ordered chronologically. */
  readonly assets: readonly SessionMediaAsset[];
  /** Total number of matching assets available in the session manifest or storage listing. */
  readonly total: number;
}

/** Data-retention or model-training compliance level reported by Vercel AI Gateway. */
export type ModelComplianceLevel = "all" | "some" | "none";

/** Video generation, editing, or extension capability reported by a video model. */
export type VideoOperation =
  | "text-to-video"
  | "image-to-video"
  | "reference-to-video"
  | "first-last-frame"
  | "extend-video"
  | "video-editing"
  | "motion-control"
  | (string & {});

/** Metadata, compliance posture, capabilities, and pricing for a cataloged video or image model. */
export interface CatalogModelInfo {
  /** Model identifier such as `"spacexai/grok-imagine-video"` or `"google/veo-3.1-generate-001"`. */
  readonly id: string;
  /** Human-readable display name for the model. */
  readonly name: string;
  /** Short summary of the model's purpose or capabilities, when available. */
  readonly description?: string;
  /** Modality category for this catalog entry. */
  readonly type: "video" | "image";
  /** Upstream provider or owner identifier such as `"spacexai"`, `"bytedance"`, or `"google"`. */
  readonly provider: string;
  /** Configured preset aliases in `models` that resolve to this model ID, when present. */
  readonly aliases?: readonly string[];
  /** Whether this model is the configured default for its modality (`model` or `imageModel`). */
  readonly isDefault?: boolean;
  /** Zero Data Retention (ZDR) compliance posture reported by AI Gateway. */
  readonly zdr?: ModelComplianceLevel;
  /** No-training compliance posture reported by AI Gateway. */
  readonly noTraining?: ModelComplianceLevel;
  /** Supported video generation, editing, or extension operations, when known. */
  readonly operations?: readonly VideoOperation[];
  /** Supported output resolutions such as `"480p"`, `"720p"`, `"1080p"`, or `"4k"`, when known. */
  readonly resolutions?: readonly string[];
  /** Supported output aspect ratios such as `"16:9"`, `"9:16"`, or `"1:1"`, when known. */
  readonly aspectRatios?: readonly string[];
  /** Supported clip durations in seconds, when known. */
  readonly durationsSeconds?: readonly number[];
  /** Whether the model supports synchronized audio generation alongside video, when known. */
  readonly generateAudio?: boolean;
  /** Supported output frame rates in frames per second, when known. */
  readonly fps?: readonly number[];
  /** Compact video or image pricing metadata reported by AI Gateway, when available. */
  readonly pricing?: Readonly<Record<string, unknown>>;
  /** Built-in usage guidance and parameter caveats for this model, when available. */
  readonly guidance?: string;
}

/** Policy filter restricting which video and image models are listed and permitted for generation. */
export interface VideoModelFilter {
  /** Zero Data Retention requirement (`true` or `"all"` requires `zdr === "all"`, `"some"` allows `"all"` or `"some"`, `false` disables ZDR filtering). */
  readonly zdr?: boolean | "all" | "some";
  /** No-training requirement (`true` or `"all"` requires `noTraining === "all"`, `"some"` allows `"all"` or `"some"`, `false` disables no-training filtering). */
  readonly noTraining?: boolean | "all" | "some";
  /** Case-insensitive allowlist of provider names matched against `provider` or the model ID prefix. */
  readonly providers?: readonly string[];
  /** Case-insensitive blocklist of provider names matched against `provider` or the model ID prefix. */
  readonly excludeProviders?: readonly string[];
  /** Optional custom predicate evaluated after declarative policy checks. */
  readonly filter?: (model: CatalogModelInfo) => boolean;
}

/** Declarative policy filter object or custom predicate function restricting permitted models. */
export type VideoModelFilterInput = VideoModelFilter | ((model: CatalogModelInfo) => boolean);

/** Input parameters accepted by the `models` catalog discovery tool. */
export interface ListModelsToolInput {
  /** Filter models by modality (`"video"`, `"image"`, or `"all"`). Defaults to `"video"`. */
  readonly type?: "video" | "image" | "all";
  /** Filter video models supporting a specific operation such as `"video-editing"` or `"extend-video"`. */
  readonly operation?: VideoOperation;
  /** Filter video models supporting a specific resolution such as `"1080p"` or `"4k"`. */
  readonly resolution?: string;
  /** Filter video models by synchronized audio generation support. */
  readonly audio?: boolean;
  /** Filter models by provider name or model ID prefix (case-insensitive). */
  readonly provider?: string;
  /** Free-text search matched case-insensitively across model ID, name, description, provider, aliases, and guidance. */
  readonly query?: string;
}

/** Output returned by the `models` catalog discovery tool. */
export interface ListModelsToolOutput {
  /** Configured default video model identifier. */
  readonly defaultVideoModel: string;
  /** Configured default keyframe image model identifier, when keyframe generation is enabled. */
  readonly defaultImageModel?: string;
  /** Configured preset aliases that remain permitted under any active `modelFilter`. */
  readonly presets?: readonly {
    /** Preset alias name configured in `models`. */
    readonly alias: string;
    /** Resolved model identifier for the preset alias. */
    readonly modelId: string;
  }[];
  /** Summary of the active `modelFilter` policy applied to catalog results, when configured. */
  readonly filteredBy?: {
    /** Active Zero Data Retention filter requirement, when set. */
    readonly zdr?: boolean | "all" | "some";
    /** Active no-training filter requirement, when set. */
    readonly noTraining?: boolean | "all" | "some";
    /** Active provider allowlist, when set. */
    readonly providers?: readonly string[];
    /** Active provider blocklist, when set. */
    readonly excludeProviders?: readonly string[];
    /** Whether a custom predicate function is active. */
    readonly customFilter?: boolean;
  };
  /** Permitted catalog models matching the requested filters, with defaults and presets ordered first. */
  readonly models: readonly CatalogModelInfo[];
  /** Total number of returned models. */
  readonly total: number;
}

/** Resolved configuration object type for the `@eve/video` extension. */
export type VideoExtensionConfig = typeof extension.config;

/** Serializable handle tracking an in-flight asynchronous video generation job across workflow steps. */
export interface VideoJobHandle {
  /** Video model identifier that owns the asynchronous operation. */
  readonly modelId: string;
  /** Opaque provider operation handle returned by `doStart`. */
  readonly operation: unknown;
  /** Provider-assigned asynchronous job identifier, when available. */
  readonly jobId?: string;
  /** Per-job HMAC signing secret used to verify gateway completion webhooks, when enabled. */
  readonly webhookSigningSecret?: string;
  /** Temporary storage keys created for staged input media that should be deleted after completion. */
  readonly stagedInputKeys?: readonly string[];
  /** Non-fatal warnings recorded when the job was submitted. */
  readonly warnings: readonly string[];
}
