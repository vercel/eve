---
"eve": patch
---

Compact high-churn workflow session state leaves inside `StateRefV1` checkpoints and fast-path `storedProjection()` and `SessionStateCursor.adopt()` to reduce warm follow-up turn replay overhead and durable step output bytes on built servers.
