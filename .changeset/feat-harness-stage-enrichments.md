---
"eve": minor
---

Add `toolChoice`, `firstChunkTimeoutMs`, and `chunkTimeoutMs` to `HarnessModelOptions` / `HarnessRequest`; add `providerOptions`, `reasoning`, `maxOutputTokens`, and `validateSummary` to `TextCompactionOptions`; add per-tool `textBefore?: "reply"` on `ToolDefinition`; preserve the original `Request` instance in `createFetchHandler` so `WeakMap<Request, ...>` auth contexts survive inline stream checks; surface durable per-turn metadata on `TurnObservation` and `EveMessageMetadata`.
