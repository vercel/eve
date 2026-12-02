---
"eve": patch
---

On a per-user model, a provider's `4xx` other than `401` fails the turn with `MODEL_CALL_FAILED` and the provider's message, and the session stays open.

An AI Gateway policy refusal, such as a provider outside the team's allowlist, also reports a `hint`.
