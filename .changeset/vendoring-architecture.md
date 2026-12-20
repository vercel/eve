---
"eve": minor
---

Remove Zod from eve's browser client bundles and declarations, declare `zod` and `@opentelemetry/api` as direct runtime dependencies, and replace eve's vendoring pipeline with a unified two-pass Rolldown build.

Browser entrypoints (`eve/client`, `eve/react`, `eve/vue`, `eve/svelte`, `eve/solid`) now carry zero runtime or declaration references to Zod and run cleanly under strict CSP without `unsafe-eval`. Runtime contract packages (`zod` and `@opentelemetry/api`) are declared in `dependencies` for deduplication and peerless installs, while vendored internal dependencies build into code-split chunks under `dist/vendor/` with generated `THIRD_PARTY_NOTICES.txt` and CycloneDX SBOM metadata.
