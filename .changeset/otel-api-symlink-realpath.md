---
"eve": patch
---

Fix `eve dev` failing every message when `@opentelemetry/api` is installed through a symlink (pnpm, or bun's isolated linker): eve now resolves the app's `@opentelemetry/api` to its real path, so it loads once.
