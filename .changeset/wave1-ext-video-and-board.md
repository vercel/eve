---
"@eve/video": patch
"@eve/board": patch
---

Pin session manifest protocols and drive video capability checks from catalog metadata in `@eve/video`, and replace unsafe casts, brittle regex claim settlement, and overloaded watch-ID validation in `@eve/board`.

- `@eve/video`: Persist `protocol: "append" | "snapshot"` on session manifests and check snapshots before append entries so upgrading a `list`-less storage adapter to support `list` never hides prior assets; quarantine legacy `manifest.json` reads and stabilize synthesized legacy IDs by storage-key hash; derive edit/extend capability checks in `engine.ts` from `catalog.ts` metadata.
- `@eve/board`: Replace `as never` casts at the `@vercel/board` client seam with explicit typed mappers and remove the test-only `withHints` export; split `extension/lib/tools.ts` behind its barrel into `policy.ts`, `settlement.ts`, `summarizers.ts`, and domain tool modules; replace tool-name regex claim settlement with explicit metadata/tags on task settlement tools, remove the unused `splitBoardText` export, and validate watch IDs with a dedicated `w-` watch-ID pattern.
