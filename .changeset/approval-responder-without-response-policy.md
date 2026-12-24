---
"eve": patch
---

Set `ctx.approval.responder` for approved tool calls whose `approval` has no `response` policy.

Previously only tools with an `approval.response` policy could see who approved the call.
