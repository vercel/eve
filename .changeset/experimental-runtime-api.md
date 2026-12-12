---
"eve": minor
---

Add `eve/experimental/runtime` and zero-Node `eve/experimental/runtime/browser` for embedding durable eve agents in any backend, serverless function, or browser tab without `withEve()`.

- Exports `defineAgent()` (with inline `sandbox`, `memory`, `skills`, `hooks`, `connections`, `subagents`), `createRuntime()`, `loadAgent()`, strategies (`memory()`, `sqlite()`, `postgres()`, `supabase()`, `upstash()`, `indexedDb()`, `vercel()`, and custom KV+CAS `storage()` with `verifySessionStorage()`), Web Fetch handlers (`createFetchHandler()`, `createQueueHandler()`, `createUIMessageHandler()`, `createChannelHandler()`), and AI SDK `useChat` helpers (`toUIMessageStreamResponse()`, `toUIMessages()`).
- Leaves root `eve`'s `defineAgent` / `AgentDefinition` untouched for strict filesystem `agent/agent.ts` authoring.
