---
"eve": patch
---

Stop following Workflow session streams whose underlying run has already ended (`completed`, `failed`, or `cancelled`) so clients terminate cleanly instead of hanging or looping on lease reconnects when a stream was never closed.
