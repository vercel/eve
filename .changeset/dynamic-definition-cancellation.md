---
"eve": patch
---

Cancelling a turn no longer logs a dynamic definition as failed or wraps the `TurnCancelledError` in `DefinitionFailedError`, and a definition doesn't start evaluating once its turn is cancelled.
