---
"eve": patch
---

Pool warm MCP clients and sandbox connections across steps and turns by `(sessionId, auth)` with idle eviction, so follow-up steps and turns skip repeated MCP handshakes and sandbox resume lookups on warm workers.
