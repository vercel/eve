---
"eve": patch
---

The private `@eve/core` runner now relays subagent approvals and questions to the parent session, adds `ctx.ask()` to builtin durable tools, and runs subagents in the background with `task_wait` and `task_cancel`.

A child that pauses on an approval or a question no longer fails closed: the parent opens a matching request, `pending()` lists it, and `answer()` forwards the answer to the child and resumes the parent, including after the storage is reopened. A background task's requests also appear in `pending()`, and `cancel()` and `end()` stop the session's background tasks.
