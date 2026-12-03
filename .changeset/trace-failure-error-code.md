---
"eve": minor
"@vercel/agent-runs": patch
---

Keep eve error codes such as `MODEL_CALL_FAILED` on failed turn and model attempt spans even when error details are redacted.

Instrumentation providers can read `errorCode` on `turn.settled`, `session.ended`, `model.settled`, and `model.retried` events without recording outputs. Agent Runs also passes a failed parent's error code to the open spans it closes.
