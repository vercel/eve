---
"eve": patch
---

An accepted answer to a running turn's `ask_question` or `ctx.ask()` question now updates `ctx.session.auth.steeredBy` the way a message does: another person's answer marks the turn as steered, so `steered()` asks the caller before the next gated call, and the caller's own answer clears `steeredBy`.
