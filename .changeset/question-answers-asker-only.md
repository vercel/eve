---
"eve": patch
---

Accept a pressed answer to an `ask_question` or `ctx.ask()` question only from the person whose message started the turn.

Before this fix, another person in a shared conversation could press an option, and the asking tool received that answer as the asker's. eve now refuses their delivery with "Only the person who asked this question can answer it." Typed replies already followed this rule, and approvals still follow their `approval.response` policy.
