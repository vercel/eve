---
"eve": patch
---

Fix core safety, delivery coalescing, error redaction, handoff, and length-truncation retry issues in the runtime.

- Require full auth-context equality (identity, issuer, authenticator, subject, and attributes, honoring `preserveAuthAttributes`) when coalescing queued or steering deliveries.
- Redact logged error messages and details when telemetry output recording (`recordOutputs`) is disabled.
- Skip prompt token measurement updates on steps with provider-executed `web_search` to prevent premature compaction.
- Skip stale-deployment cached/remembered session inbox owners before resuming hooks.
- Emit `turn.settled` (`failed`) before terminal `session.ended` (`failed`) on session-ending turn failures.
- Throw `NonRetryableError` when sending to an ended or stranded subagent session.
- Run channel `deliver` hooks inside the active eve context so `defineState` handles work.
- Remove obsolete sandbox-provider compatibility blocking during deployment handoff.
- Track truncated tool names and cap consecutive `finishReason: "length"` empty-response retries to 1 (and length continuations to 2) with targeted recovery nudges.
