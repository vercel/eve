---
"eve": minor
---

Add the `eve/bundle` entry point, whose `compilePortableBundle({ startPath, outDir })` compiles an app into a bundle with no host-local paths that runs from any directory.

A portable bundle loads under any eve release with the same `BUNDLE_FORMAT_VERSION` and fails with `IncompatibleBundleFormatError` otherwise. It imports the compiled `zod` copy through the new `eve/internal/compiled/*` export, and rejects extensions that import other eve-internal `#` modules, such as `eve/extensions/self-modification/local`, with an explicit error. Paths outside the app root, such as an extension installed in a hoisted `node_modules`, are written as `eve-package:` paths relative to their package, never as host paths.

Every compiled `agent-entry.mjs` now exports `bundleFormatVersion`, `agentEntryData` (paths relative to the app) and `createAgentEntry(data)` instead of a default `agentEntry`, and every `compile-metadata.json` records `bundleFormatVersion`.
