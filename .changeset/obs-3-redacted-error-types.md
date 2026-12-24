---
"eve": patch
---

Preserve allowlisted thrown model error class names on `model.retried` and `model.settled` spans even when `recordOutputs` is `false`, without exposing arbitrary error names to output-redacting exporters.
