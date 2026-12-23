---
"eve": minor
---

Support returning `agentRouter()` from `defineDynamic()`, preserve `interactionOnly` metadata on dynamically returned built-in tools (`askQuestion`, `sleep`, `noReply`) across metadata-only reads, and reject static-only plain `agent` cleanly when returned from `defineDynamic()`.
