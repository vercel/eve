---
"eve": minor
"@eve/quickjs": minor
"@eve/channel-photon": minor
---

Remove Zod from eve's browser client bundles and declarations, declare `zod` and `@opentelemetry/api` as direct runtime dependencies, replace eve's vendoring pipeline with a declarative two-pass Rolldown build, and introduce the `@eve/quickjs` and `@eve/channel-photon` companion packages.

Browser entrypoints (`eve/client`, `eve/client/errors`, `eve/react`, `eve/vue`, `eve/svelte`, `eve/solid`) now carry zero runtime or declaration references to Zod and run cleanly under strict CSP without `unsafe-eval`. Runtime contract packages (`zod` and `@opentelemetry/api`) are declared in `dependencies` for deduplication and peerless installs, while vendored internal dependencies build into code-split chunks under `dist/vendor/` with generated `THIRD_PARTY_NOTICES.txt` and CycloneDX SBOM metadata. Experimental QuickJS workflow VM binary assets now ship via `@eve/quickjs`, and Photon iMessage is available via `@eve/channel-photon` while `eve/channels/photon` is marked `@deprecated` for removal in eve 2.0. The quarantined `packages/eve/src/backcompat/bundle-v1/` shims (`eve/internal/compiled/*`) preserve bidirectional `BUNDLE_FORMAT_VERSION = 1` compatibility and will be removed when `BUNDLE_FORMAT_VERSION` increments (in eve 2.0).
