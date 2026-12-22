---
"eve": patch
---

Resume a code-mode program when every pending approval in its batch is denied, so the call rejects with a catchable `ToolError` instead of leaving the turn parked.
