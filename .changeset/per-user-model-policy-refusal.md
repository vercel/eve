---
"eve": patch
---

When AI Gateway refuses a model call by team policy, such as a provider outside the team's allowlist, the turn fails with `MODEL_CALL_FAILED` and AI Gateway's message, including on a per-user model, and the session stays open.
