---
"eve": minor
---

Embed an agent in a server or browser application with `createAgent()` from `eve/experimental/agent` or `eve/experimental/agent/browser`.

Pass an inline definition or a session ID resolver. The server entry also accepts agents loaded from disk with `loadAgent()`. Use `eve/experimental/agent/storage` for in-memory storage, IndexedDB, custom key-value stores, or Vercel World on the server. Filesystem definitions still use `defineAgent()` from `eve`.
