---
"eve": patch
---

Stop SvelteKit production handles from bundling server-only modules, remove dead workflow-cache pruning and development-environment staging code, break the `discover` to `internal/nitro` cycle and `framework` to `compiler` import, fix extension mount query parsing and atomic workflow manifest writes, and clone channel adapters during resolution instead of mutating singletons in place.
