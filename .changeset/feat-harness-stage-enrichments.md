---
"eve": minor
---

Add `toolChoice`, `firstChunkTimeoutMs`, and `chunkTimeoutMs` to `HarnessModelOptions` / `HarnessRequest`; add `providerOptions`, `reasoning`, `maxOutputTokens`, and `validateSummary` to `TextCompactionOptions`; add per-tool `textBefore?: "reply"` on `ToolDefinition`; surface durable per-turn metadata on `TurnObservation` and `EveMessageMetadata`.
