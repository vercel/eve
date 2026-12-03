---
title: "Video Generation"
description: "Generate, keyframe, inspect, edit, extend, and publish videos in eve agents with durable background workflow tasks, multi-model routing, provider-agnostic storage, and inline Slack delivery."
---

`@eve/video` adds end-to-end video production to an eve agent. Mounting it registers six tools (`generate`, `keyframe`, `inspect`, `publish`, `list`, and `models`), the `video-production` skill, and model instructions. `<mount>__generate` runs as a background [workflow task](/docs/tools/workflows#run-calls-as-tasks-task) (`defineWorkflowTool({ task })`) backed by AI SDK or Vercel AI Gateway video models: each call returns a task receipt immediately, pauses without holding serverless compute, survives restarts and redeploys, and delivers the finished video in a `<task_result>` message. Output saves through a provider-agnostic storage interface with a compaction-proof session manifest, and `slackVideoRenderer()` uploads completed videos, cuts, and keyframes inline to Slack threads.

## Install and mount

Install `@eve/video` in your agent project (`eve >= 1.6.0`, Node.js `>= 24`):

```bash
pnpm add @eve/video
```

Add a mount file at `agent/extensions/video.ts`:

```ts title="agent/extensions/video.ts"
import video from "@eve/video";

export default video({
  // Omit all fields to use spacexai/grok-imagine-video, spacexai/grok-imagine-image-2.0,
  // webhook: "auto", and automatic storage.
});
```

Mounting at `agent/extensions/video.ts` adds these contributions under the `video__` prefix:

| Contribution              | Kind                     | Purpose                                                                                            |
| ------------------------- | ------------------------ | -------------------------------------------------------------------------------------------------- |
| `video__generate`         | Background workflow task | Generate, edit, or extend videos from prompts, keyframes, or reference media.                      |
| `video__keyframe`         | Tool                     | Generate still opening/closing frames and character or brand sheets before animating.              |
| `video__inspect`          | Tool                     | Probe container metadata and extract frames, contact sheets, or final frames via sandbox `ffmpeg`. |
| `video__publish`          | Tool                     | Persist and deliver sandbox-edited cuts or promoted `publish: false` drafts to Slack.              |
| `video__list`             | Tool                     | Recall session takes (`take-01`), keyframes (`kf-01`), and published cuts (`cut-01`) across turns. |
| `video__models`           | Tool                     | Discover video and keyframe image models with live capabilities, pricing, and `modelFilter` state. |
| `video__video-production` | Skill                    | Multi-shot playbook covering keyframes, draft-to-hero models, critique loops, and `ffmpeg` edits.  |

String model IDs route through Vercel AI Gateway and require `AI_GATEWAY_API_KEY` or Vercel OIDC credentials. To call a provider directly without AI Gateway, pass an AI SDK v4 or v3 `VideoModel` to `model` (or `models`) and an AI SDK v4 or v3 `ImageModel` to `imageModel`.

## Entry points

`@eve/video` exposes six subpaths:

| Subpath              | Exports                                                                                                               |
| -------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `@eve/video`         | Default export (`video`) extension factory.                                                                           |
| `@eve/video/tools`   | `generate`, `keyframe`, `inspect`, `publish`, `list`, and `models` tool definitions (read `extension.config` lazily). |
| `@eve/video/types`   | Public TypeScript interfaces for tool inputs, progress updates, outputs, catalog models, `modelFilter`, and models.   |
| `@eve/video/storage` | `localDisk()`, `inMemory()`, and `VideoStorage` contract types.                                                       |
| `@eve/video/vercel`  | `vercelBlob()` storage adapter and `VercelBlobVideoStorageOptions`.                                                   |
| `@eve/video/slack`   | `slackVideoRenderer()` and `SlackVideoRendererOptions` for inline Slack thread uploads.                               |

## Background execution and webhooks

Each `<mount>__generate` call runs as a `defineWorkflowTool({ task })` workflow run that returns a task receipt immediately and delivers the finished video in a `<task_result>` message. The model can wait with `eve__task_wait` or cancel with `eve__task_cancel` (see [Tasks](/docs/tools/tasks)).

- **Webhook-first (`webhook: "auto"`, default):** uses `createWebhook({ respondWith: "manual" })` when the video model supports native terminal webhooks (such as Vercel AI Gateway models) and the host exposes a public `https://` webhook URL. Callbacks verify `x-ai-gateway-signature` (`401` on invalid signatures, switching to polling after 10 invalid deliveries; `204` on verified deliveries). A 20-second fallback poll runs alongside the webhook so jobs finish even if callbacks are blocked.
- **Polling fallback:** falls back to `sleep()` polling (`poll.intervalMs`, default `5000` ms; `poll.timeoutMs`, default `600000` ms) in local `eve dev`, for direct provider models without native terminal webhooks (such as `@ai-sdk/google` or `@ai-sdk/klingai`), or when `webhook: "never"` is set.
- **Single-step models:** models that implement only `doGenerate` (without `doStart` and `doStatus`) finish inside a single `"use step"`.
- **Payload boundary and cleanup:** completed videos download and persist inside the same `"use step"` as the terminal status check so multi-megabyte bytes never cross the Workflow step boundary. Large local inputs (> 180 KiB) stage to public HTTPS storage (`ttlDays: 1`) and are deleted in `finally`, including on cancel or timeout.

## Configure video and image models

Omit `model` to use `"spacexai/grok-imagine-video"`, which supports text-to-video, image-to-video, `references`, audio, in-place editing, and extension. Omit `imageModel` to use `"spacexai/grok-imagine-image-2.0"` for `<mount>__keyframe`, or set `imageModel: false` to disable keyframe generation.

The agent can pass any video model ID string directly via `model` on `<mount>__generate` (or any image model ID on `<mount>__keyframe`). To advertise recommended models, define short preset aliases (for example, fast drafts before hero renders and upscaling), or register custom `VideoModel` instances, configure `models`:

```ts title="agent/extensions/video.ts"
import video from "@eve/video";

export default video({
  model: "spacexai/grok-imagine-video",
  models: {
    draft: "spacexai/grok-imagine-video-1.5-lite",
    hero: "bytedance/seedance-2.5",
    edit: "spacexai/grok-imagine-video",
    upscale: "topaz/proteus",
  },
  imageModel: "spacexai/grok-imagine-image-2.0",
  defaults: {
    aspectRatio: "16:9",
    resolution: "720p",
    duration: 6,
    audio: true,
  },
  gateway: {
    apiKey: process.env.AI_GATEWAY_API_KEY,
  },
  providerOptions: {
    bytedance: { pollTimeoutMs: 600_000 },
  },
});
```

- **Named presets (`Record<string, string | VideoModelLike>`):** the agent can pass an alias such as `model: "draft"` or `model: "hero"`, any configured model ID, or any Gateway video model ID string to `<mount>__generate`.
- **Model list (`(string | VideoModelLike)[]`):** pass `models: ["bytedance/seedance-2.5-flash", "bytedance/seedance-2.5", "google/veo-3.1-generate-001"]` to surface those models (and their guidance) in the prompt or register custom `VideoModel` instances without aliases.
- **Separate mounts:** mount `@eve/video` at separate paths (for example `agent/extensions/video.ts` and `agent/extensions/video-hq.ts`) when you want distinct defaults, limits, or approval policies per model.

### Discover models and filter by policy

`<mount>__models` queries the live Vercel AI Gateway `/v1/models` catalog (cached in memory for 5 minutes), merges any configured custom `VideoModel` / `ImageModel` instances and `models` aliases, and filters by modality (`type`), capability (`operation`, `resolution`, `audio`), `provider`, or free-text `query`.

To restrict which video and keyframe image models your agent can list or invoke—for example, enforcing Zero Data Retention (ZDR) on Vercel—configure `modelFilter`:

```ts title="agent/extensions/video.ts"
import video from "@eve/video";

export default video({
  modelFilter: {
    zdr: true,
    noTraining: "all",
    providers: ["google", "spacexai"],
    excludeProviders: ["bytedance"],
    filter: (model) => model.type === "image" || model.generateAudio !== false,
  },
});
```

You can also pass a bare predicate function `modelFilter: (model) => model.zdr === "all"` or a minimal ZDR-only policy `modelFilter: { zdr: true }`:

- **Compliance levels (`zdr`, `noTraining`):** `true` or `"all"` requires `"all"` compliance, `"some"` allows `"all"` or `"some"`, and `false` disables that check.
- **Provider allowlist / blocklist (`providers`, `excludeProviders`):** case-insensitive match against `model.provider` (`owned_by`) or the model ID prefix.
- **Custom predicate (`filter` or function shorthand):** receives each `CatalogModelInfo` entry (including live capabilities, compliance posture, pricing, `aliases`, and `isDefault`).
- **Fail-closed pre-flight enforcement:** when `modelFilter` is active, both `<mount>__generate` and `<mount>__keyframe` verify the resolved model against the filtered catalog before staging media or calling the provider, rejecting excluded or unlisted Gateway model IDs with zero provider billing. `<mount>__models` also filters reported `presets` to compliant models.

## Multi-shot workflow and session tools

The studio tools share a session-scoped manifest (persisted to backing storage and mirrored to the sandbox) that assigns short IDs—`take-01` for generated videos, `kf-01` for keyframes, and `cut-01` for published cuts—so the agent can reference earlier assets across long sessions and context compaction.

### Lock visuals with keyframes

Call `<mount>__keyframe` to generate hero opening and closing frames or character and brand reference sheets before spending video budget. Pass the returned keyframe ID (such as `"kf-01"`), `storageKey`, or sandbox `path` into `<mount>__generate` via `start`, `end`, or `references`.

### Edit, extend, and draft privately

To edit or extend an earlier clip, call `<mount>__generate` with `video` set to its take ID (`"take-01"`), `storageKey`, public `https://` URL, or sandbox `path`:

- **Default (edit in place):** omit `extend` to modify the existing clip according to `prompt`. `@eve/video` omits `duration` and `aspectRatio` (including values from `defaults`) so in-place edits match the source clip.
- **Extend (`extend: true`):** continues the video from its last frame according to `prompt`, keeping `duration` for the extension segment.
- **Readable names and private drafts:** pass `name` (such as `"scene-1-intro"`) for readable filenames and `publish: false` for internal drafts or B-roll that should not upload directly to Slack.

`video` cannot be combined with `start` or `end`, and `extend: true` requires `video`. `@eve/video` translates `video` and `extend` to the active provider's native API:

- **`spacexai/grok-imagine-video` (default, and direct xAI models):** forwards `video` via `providerOptions.xai.videoUrl` and sets `mode: "extend-video"` when `extend: true`. On edits, `resolution` is also omitted because Grok rejects it. Local bytes and `storageKey` inputs stage automatically or sign via `storage.getSignedUrl` (including on private Vercel Blob stores).
- **`bytedance/seedance-2.5` and `bytedance/seedance-2.5-flash`:** prepends `video` as the first entry of `inputReferences` (before additional `references`) and omits `aspectRatio` (including from `defaults`) on extensions as well as edits.
- **`bfl/flux-3-video`, `topaz/*`, and other models:** prepends `video` as the first entry of `inputReferences` with explicit `mediaType`, staging large local inputs to public HTTPS storage on AI Gateway async models.
- **Generation-only models (such as `spacexai/grok-imagine-video-1.5*` and `google/veo-*`):** iterate by generating a new take with a refined `prompt`, reusing `seed`, `start`, `end`, or image `references`, or chaining from an extracted last frame via `<mount>__inspect`.

### Inspect takes and chain frames

Call `<mount>__inspect` on a take ID, `storageKey`, `https://` URL, or sandbox path to probe dimensions, duration, codecs, and audio track presence. When the agent has a sandbox with `ffmpeg`, pass `frames` to extract evenly spaced stills and a tiled contact sheet for visual self-critique, `timestamps` for exact moments, or `lastFrame: true` (with optional `outputDir`) to extract a continuation frame for the next shot's `start`.

### Publish cuts and recall session history

- **Publish (`<mount>__publish`):** pass a sandbox-edited or `ffmpeg`-stitched file path, a `storageKey`, or a `publish: false` take ID (`"take-02"`) with optional `title`, `name`, and `caption` to store the cut (`"cut-01"`) and upload it inline in Slack.
- **Recall (`<mount>__list`):** list earlier session takes, keyframes, and published cuts chronologically, filtered by `kind` (`"video"`, `"keyframe"`, `"published"`, or `"all"`) and `limit`.
- **Production skill (`<mount>__video-production`):** bundles guidance for shot planning, keyframe-first direction, draft-to-hero model selection, visual critique with `inspect`, frame chaining, and `ffmpeg` post-production.

[Storage, Sandbox Saving, Approvals, Limits, and Slack Playback](./_parts/video/storage-and-delivery.md "eve:include")

[Configuration Reference: Extension, Slack, and Storage Options](./_parts/video/configuration-reference.md "eve:include")

[Tool Parameters and Output Reference](./_parts/video/tool-reference.md "eve:include")

## Related

- [Extensions](/docs/extensions): mount, configure, and override extension packages
- [Tools](/docs/tools): static tools, approval policies, and tool outputs
- [Workflows as tools](/docs/tools/workflows): write background `task` tools that pause without holding compute
- [Tasks](/docs/tools/tasks): understand how models wait for and cancel background tasks
- [Slack channel reference](/docs/channels/slack/reference): configure `uploadPolicy`, attachments, and custom renderers
- [Package README](https://github.com/vercel/eve/tree/main/packages/eve-video): entry points and local validation commands
