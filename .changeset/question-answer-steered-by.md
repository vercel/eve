---
"eve": patch
---

Record cross-principal responders in `steeredBy` when another authenticated user answers an open `ctx.ask()` or `ask_question` prompt, and refuse unauthenticated answers to questions on authenticated turns so `turn_steered` guards remain enforced without blocking collaborative answers.
