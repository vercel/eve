---
"eve": minor
---

Automatically suppress AI Gateway transcripts (`providerOptions.gateway.transcripts: false`) and align AI SDK telemetry content capture (`recordInputs` / `recordOutputs`) with the resolved `tracePolicy` decision across turns, compaction, `decide()` / `auto()`, local subagents, and remote `eve.audience` baggage, including when OpenTelemetry is disabled.
