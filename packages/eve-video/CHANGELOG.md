# @eve/video

## 0.1.5

Released 2027-01-01 · [Compare with 0.1.4](https://github.com/vercel/eve/compare/%40eve%2Fvideo%400.1.4...%40eve%2Fvideo%400.1.5)

### Bug Fixes

- Enforce root directory containment checks when reading and writing local disk storage entries. ([#8482](https://github.com/vercel/eve/pull/8482))

### Dependencies

- Updated eve to 1.34.0.

## 0.1.4

Released 2026-12-25 · [Compare with 0.1.3](https://github.com/vercel/eve/compare/%40eve%2Fvideo%400.1.3...%40eve%2Fvideo%400.1.4)

### Features

- Upgrade vendored runtime dependencies (`@vercel/sandbox` 5.4.1, `@vercel/connect` 3.0.8, `@vercel/oidc` 6.0.8, `@vercel/queue` 0.12.1, `@modelcontextprotocol/server` 2.6.0, `chat` 4.49.0, and `ai` 7.1.20) to shrink duplicate runtime bundles, adopt native `McpServer.registerResource()` registration (including the `skill://{+path}` resource template) and structured MCP SDK logging, support named Vercel Drive snapshot mounts (`VercelSandboxMount`), add `CardText` `color` support, and align `@eve/self-improvement` and `@eve/video` with the updated SDKs. ([#8322](https://github.com/vercel/eve/pull/8322))

### Dependencies

- Updated eve to 1.28.0.

## 0.1.3

Released 2026-12-21 · [Compare with 0.1.2](https://github.com/vercel/eve/compare/%40eve%2Fvideo%400.1.2...%40eve%2Fvideo%400.1.3)

### Features

- Update `@vercel/blob` to `3.0.1` so vendored and bundled Blob SDK builds drop `undici` and other removed runtime dependencies.
  Also removes the obsolete `undici` replacement rule and `scripts/shims/fetch.mjs` from `eve`'s vendor policy, along with the removed transitive license notices from `@eve/self-improvement`. ([#8138](https://github.com/vercel/eve/pull/8138))

### Dependencies

- Updated eve to 1.22.0.

## 0.1.2

Released 2026-12-19 · [Compare with 0.1.1](https://github.com/vercel/eve/compare/%40eve%2Fvideo%400.1.1...%40eve%2Fvideo%400.1.2)

### Features

- Update `@vercel/blob` to `3.0.0` and `@vercel/oidc` to `6.0.5` for DPoP local OIDC token refresh support and aligned vendored OIDC copies. ([#8068](https://github.com/vercel/eve/pull/8068))

### Dependencies

- Updated eve to 1.21.0.

## 0.1.1

Released 2026-12-13 · [Compare with 0.1.0](https://github.com/vercel/eve/compare/%40eve%2Fvideo%400.1.0...%40eve%2Fvideo%400.1.1)

### Bug Fixes

- Harden sandbox network policy leases, pre-read size limits, and command timeouts in `@eve/self-improvement` and `@eve/agent-browser`, pin `@eve/video` manifest protocols and catalog-driven capabilities, replace unsafe casts and regex claim settlement in `@eve/board`, and embed built-in computer-use and git scripts as raw asset imports. ([#7695](https://github.com/vercel/eve/pull/7695))

### Dependencies

- Updated eve to 1.12.0.

## 0.1.0

Released 2026-12-03 · [View commits](https://github.com/vercel/eve/commits/%40eve%2Fvideo%400.1.0)

### Features

- Add `@eve/video`, an eve extension for durable video generation, keyframe creation, frame inspection, publishing, live model catalog discovery, and session asset recall across AI SDK and Vercel AI Gateway models.
  Includes the `generate` background workflow task (with webhook-first delivery and durable `sleep()` polling fallback), `keyframe`, `inspect`, `publish`, `list`, and `models` tools, `modelFilter` policy enforcement (ZDR, no-training, provider allow/blocklists, and custom predicates), the `video-production` skill, multi-model `models` routing and `imageModel` configuration, provider-agnostic `VideoStorage` adapters (`vercelBlob()`, `localDisk()`, `inMemory()`), and `slackVideoRenderer()` for inline Slack thread playback. ([#6917](https://github.com/vercel/eve/pull/6917))

### Dependencies

- Updated eve to 1.8.0.
