# @eve/video

## 0.1.0

Released 2026-12-03 · [View commits](https://github.com/vercel/eve/commits/%40eve%2Fvideo%400.1.0)

### Features

- Add `@eve/video`, an eve extension for durable video generation, keyframe creation, frame inspection, publishing, live model catalog discovery, and session asset recall across AI SDK and Vercel AI Gateway models.
  Includes the `generate` background workflow task (with webhook-first delivery and durable `sleep()` polling fallback), `keyframe`, `inspect`, `publish`, `list`, and `models` tools, `modelFilter` policy enforcement (ZDR, no-training, provider allow/blocklists, and custom predicates), the `video-production` skill, multi-model `models` routing and `imageModel` configuration, provider-agnostic `VideoStorage` adapters (`vercelBlob()`, `localDisk()`, `inMemory()`), and `slackVideoRenderer()` for inline Slack thread playback. ([#6917](https://github.com/vercel/eve/pull/6917))

### Dependencies

- Updated eve to 1.8.0.
