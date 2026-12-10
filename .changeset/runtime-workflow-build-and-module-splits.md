---
"eve": patch
---

Extract the Workflow build pipeline out of `hosts/workflow`, decouple `internal/nitro` and `sandbox/` build orchestration, break the `runtime -> compiler` cycle, and split oversized internal modules.
