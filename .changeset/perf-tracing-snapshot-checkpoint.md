---
"@vercel/agent-runs": patch
"eve": patch
---

Eliminate redundant recursive trace snapshot serialization and coalesce concurrent durable trace checkpoints to reduce multi-step tool turn overhead on built servers.
