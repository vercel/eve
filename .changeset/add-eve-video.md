---
"@eve/video": minor
---

Add `@eve/video`, an eve extension for durable video generation, keyframe creation, frame inspection, publishing, and session asset recall across AI SDK and Vercel AI Gateway models.

Includes the `generate` background workflow task (with webhook-first delivery and durable `sleep()` polling fallback), `keyframe`, `inspect`, `publish`, and `list` tools, the `video-production` skill, multi-model `models` routing and `imageModel` configuration, provider-agnostic `VideoStorage` adapters (`vercelBlob()`, `localDisk()`, `inMemory()`), and `slackVideoRenderer()` for inline Slack thread playback.
