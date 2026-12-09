---
"eve": patch
---

Another person's accepted answer to a running turn's `ask_question` or `ctx.ask()` question now adds them to `ctx.session.auth.steeredBy`, so `steered()` asks the caller before the next gated call.

The caller's own answer leaves `steeredBy` unchanged, answers to a protocol-2 remote agent's question don't steer the parent turn, and the asking workflow tool's own code after `ctx.ask()` keeps its start-of-call authority.
