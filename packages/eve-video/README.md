# @eve/video

`@eve/video` adds end-to-end video production to an eve agent: background video generation (`generate` as a `defineWorkflowTool({ task })`), still keyframe creation (`keyframe`), video metadata probing and frame extraction (`inspect`), cut publishing (`publish`), compaction-proof session asset recall (`list`), live model catalog discovery (`models`), and the `video-production` skill, backed by AI SDK and Vercel AI Gateway models, policy-based `modelFilter` enforcement, provider-agnostic storage, and inline Slack thread delivery.

## Install

Install `@eve/video` in an eve agent project (`eve >= 1.6.0`, Node.js `>= 24`):

```sh
pnpm add @eve/video
```

Mount the extension under `agent/extensions/`:

```ts
// agent/extensions/video.ts
import video from "@eve/video";

export default video({
  // Optional: enforce Zero Data Retention (or provider / noTraining / custom predicates).
  modelFilter: { zdr: true },
  // Optional: define named presets or custom model instances in addition to arbitrary model IDs.
  models: {
    draft: "spacexai/grok-imagine-video-1.5-lite",
    hero: "google/veo-3.1-generate-001",
    edit: "spacexai/grok-imagine-video",
    upscale: "topaz/proteus",
  },
});
```

Mounting at `agent/extensions/video.ts` adds `video__generate`, `video__keyframe`, `video__inspect`, `video__publish`, `video__list`, `video__models`, the `video__video-production` skill, and model instructions. String model IDs route through Vercel AI Gateway (`AI_GATEWAY_API_KEY` or Vercel OIDC), and you can pass AI SDK v4 or v3 `VideoModel` / `ImageModel` instances directly.

## Inline Slack playback

Add `slackVideoRenderer()` to your Slack channel and raise `uploadPolicy.maxBytes` (default 25 MB) when users share phone videos or reference clips in threads:

```ts
// agent/channels/slack.ts
import { slackChannel } from "eve/channels/slack";
import { slackVideoRenderer } from "@eve/video/slack";

export default slackChannel({
  uploadPolicy: { maxBytes: 100 * 1024 * 1024 },
  renderers: [slackVideoRenderer()],
});
```

`slackVideoRenderer()` shares the `storage` configured on `video(...)` automatically, observes `generate`, `publish`, and `keyframe` (toggle via `includeKeyframes`), skips `publish: false` drafts, and uses readable filenames and optional captions.

## Entry points

- `@eve/video`: default export (`video`) extension factory.
- `@eve/video/tools`: `generate`, `keyframe`, `inspect`, `publish`, `list`, and `models` tool definitions (read `extension.config` lazily and fall back to defaults without a mount).
- `@eve/video/types`: public TypeScript types for tool inputs, progress updates, outputs, catalog models, `modelFilter` policies, session manifest assets, and model interfaces.
- `@eve/video/storage`: `localDisk()`, `inMemory()`, and `VideoStorage` contract types.
- `@eve/video/vercel`: `vercelBlob()` storage adapter and `VercelBlobVideoStorageOptions`.
- `@eve/video/slack`: `slackVideoRenderer()` and `SlackVideoRendererOptions` for uploading completed videos, cuts, and keyframes inline in Slack threads.

See [Video Generation](https://eve.dev/docs/extensions/video) ([`docs/extensions/video.md`](../../docs/extensions/video.md)) for configuration, multi-model routing, webhooks, editing and extension, storage auto-selection, Slack sessions, approval policies, and limits.

## Validate

```sh
pnpm --filter @eve/video typecheck
pnpm --filter @eve/video build
pnpm --filter @eve/video test:unit
pnpm --filter @eve/video test:integration
```
