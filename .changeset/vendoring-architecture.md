---
"eve": minor
---

Replace the `#compiled/*` shadow vendoring pipeline with a declarative `vendor.policy.mjs` two-pass `dist/vendor/` build, promote `zod` and `@opentelemetry/api` to direct runtime dependencies, and eliminate Zod from browser client bundles and declarations.

Browser entrypoints (`eve/client`, `eve/client/errors`, `eve/react`, `eve/vue`, `eve/svelte`, `eve/solid`) now carry zero Zod runtime or declaration dependencies, resolving double-Zod browser bundle bloat (#7292) and CSP `unsafe-eval` issues (#5365). `@opentelemetry/api` moves from optional `peerDependencies` to direct `dependencies` alongside `zod` so a single copy is shared across app and vendored code. Replaced `@vercel/sdk`, `@shadcn/registry`, `@ai-sdk/google` provider tool descriptors, and `@standard-schema/spec` in-tree, and generated `dist/vendor/sbom.cdx.json` and `dist/THIRD_PARTY_NOTICES.txt` from the rendered vendor graph.

Sunset: `packages/eve/src/backcompat/bundle-v1/` (supporting legacy `eve/internal/compiled/*` specifiers for `BUNDLE_FORMAT_VERSION = 1` portable bundles) will be removed when `BUNDLE_FORMAT_VERSION` increments (in `eve` 2.0).
