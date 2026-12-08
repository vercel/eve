---
"eve": patch
---

Only the person whose turn asked a question can now answer it, as with approvals.

In a shared conversation such as a Slack thread, eve refuses another person's answer to an `ask_question` or `ctx.ask()` question, including questions from child agents, and keeps the question open.
