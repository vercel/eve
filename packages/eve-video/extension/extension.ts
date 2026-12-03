import { defineExtension } from "eve/extension";
import type { Approval } from "eve/tools/approval";
import { z } from "zod";

import { isImageModelLike, isVideoModelLike } from "./lib/model.ts";
import type { VideoStorage } from "./lib/storage/types.ts";
import type {
  CatalogModelInfo,
  GenerateVideoToolInput,
  ImageModelLike,
  VideoModelLike,
} from "./lib/types.ts";

const str = () => z.string().min(1).optional();
const modelInputSchema = z.union([
  z.string().min(1),
  z.custom<VideoModelLike>(isVideoModelLike, "expected a v4 or v3 video model"),
]);
const imageModelInputSchema = z.union([
  z.literal(false),
  z.string().min(1),
  z.custom<ImageModelLike>(isImageModelLike, "expected a v4 or v3 image model"),
]);
const complianceFilterSchema = z.union([z.boolean(), z.enum(["all", "some"])]);
const modelFilterPredicateSchema = z.custom<(model: CatalogModelInfo) => boolean>(
  (v) => typeof v === "function",
  "expected a model filter predicate function",
);

/** Adds durable video generation, keyframe creation, inspection, publishing, model discovery, and session history tools to an eve agent. */
export default defineExtension({
  config: z.object({
    /** Default video model ID or v4/v3 model instance (defaults to `"spacexai/grok-imagine-video"`). */
    model: modelInputSchema.optional(),
    /** Optional preset aliases or additional video models/instances highlighted in guidance and resolvable by name per call. */
    models: z
      .union([z.array(modelInputSchema).min(1), z.record(z.string().min(1), modelInputSchema)])
      .optional(),
    /** Image model ID or v4/v3 model instance for `keyframe` generation (defaults to `"spacexai/grok-imagine-image-2.0"`), or `false` to disable. */
    imageModel: imageModelInputSchema.optional(),
    /** Optional policy filter restricting which video and image models are listed by `models` and permitted by `generate` and `keyframe`. */
    modelFilter: z
      .union([
        modelFilterPredicateSchema,
        z
          .object({
            /** Zero Data Retention requirement (`true` or `"all"` requires `zdr === "all"`, `"some"` allows `"all"` or `"some"`, `false` disables ZDR filtering). */
            zdr: complianceFilterSchema.optional(),
            /** No-training requirement (`true` or `"all"` requires `noTraining === "all"`, `"some"` allows `"all"` or `"some"`, `false` disables no-training filtering). */
            noTraining: complianceFilterSchema.optional(),
            /** Case-insensitive allowlist of provider names matched against `provider` or the model ID prefix. */
            providers: z.array(z.string().trim().min(1)).optional(),
            /** Case-insensitive blocklist of provider names matched against `provider` or the model ID prefix. */
            excludeProviders: z.array(z.string().trim().min(1)).optional(),
            /** Optional custom predicate evaluated after declarative policy checks. */
            filter: modelFilterPredicateSchema.optional(),
          })
          .strict(),
      ])
      .optional(),
    /** Storage adapter for generated videos, or `false` to disable external storage. */
    storage: z
      .union([
        z.literal(false),
        z.custom<VideoStorage>(
          (v) => typeof v === "object" && v !== null && typeof Reflect.get(v, "put") === "function",
          "expected a VideoStorage adapter with a put() method",
        ),
      ])
      .optional(),
    /** Custom Vercel AI Gateway connection options for string video model IDs. */
    gateway: z
      .object({
        /** API key or access token sent to AI Gateway instead of the default credentials. */
        apiKey: str(),
        /** Custom AI Gateway base URL prefix. */
        baseURL: str(),
        /** Additional HTTP headers sent with AI Gateway requests. */
        headers: z.record(z.string(), z.string()).optional(),
      })
      .optional(),
    /** Default generation parameters applied when a tool call omits them. */
    defaults: z
      .object({
        /** Default aspect ratio such as `"16:9"`, `"9:16"`, or `"auto"`. */
        aspectRatio: str(),
        /** Default output resolution such as `"720p"`, `"1080p"`, or `"1280x720"`. */
        resolution: str(),
        /** Default target duration in seconds. */
        duration: z.number().positive().optional(),
        /** Default flag controlling whether generated videos include audio. */
        audio: z.boolean().optional(),
        /** Default output frame rate in frames per second. */
        fps: z.number().positive().optional(),
      })
      .optional(),
    /** Polling interval and timeout settings for asynchronous video generation jobs. */
    poll: z
      .object({
        /** Milliseconds to wait between status checks. */
        intervalMs: z.number().int().min(100).max(60_000).optional(),
        /** Maximum milliseconds to wait before timing out an asynchronous job. */
        timeoutMs: z.number().int().min(100).max(7_200_000).optional(),
      })
      .optional(),
    /** Controls webhook-driven completion (`"auto"` by default, or `"never"` to always poll). */
    webhook: z.enum(["auto", "never"]).optional(),
    /** Safety and cost limits enforced before submitting or downloading videos. */
    limits: z
      .object({
        /** Maximum allowed video duration in seconds. */
        maxDurationSeconds: z.number().positive().optional(),
        /** Maximum number of videos allowed per tool invocation. */
        maxVideosPerCall: z.number().int().min(1).optional(),
        /** Maximum size in bytes for input media files read from the sandbox. */
        maxInputBytes: z.number().int().positive().optional(),
        /** Maximum size in bytes for each downloaded generated video. */
        maxOutputBytes: z.number().int().positive().optional(),
      })
      .optional(),
    /** Optional approval policy or configuration gating video `generate` tool execution. */
    approval: z
      .custom<Approval<GenerateVideoToolInput>>(
        (v) =>
          typeof v === "function" ||
          (typeof v === "object" && v !== null && typeof Reflect.get(v, "request") === "function"),
        "expected an approval policy or configuration",
      )
      .optional(),
    /** Provider-specific options forwarded to the underlying video model call. */
    providerOptions: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
  }),
});
