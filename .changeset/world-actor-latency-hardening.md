---
"eve": patch
---

Reduce embedded session storage round trips and keep streaming replies recoverable across worker handoffs and disconnects.

The unpublished `postgres()` strategy now uses native storage unless `blobs` or `spillThresholdBytes` enables spill. Keep spill settings consistent across workers. For development tables containing spilled values, explicitly set the previous threshold (64 KiB by default) and use the same blob store.
