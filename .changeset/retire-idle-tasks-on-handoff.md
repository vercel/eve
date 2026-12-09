---
"eve": minor
---

Retire idle resumable tasks (declared subagents, built-in `agent` copies, and `serve` workflow tools) when a Workflow session moves to a new deployment, emitting `task.ended` with `reason: "deployment-handoff"`, ending the previous deployment's idle task runs, and preserving unread results and late usage accounting while keeping idle tasks alive across same-deployment compaction handoffs.

Thanks @zackleman for reporting this and proposing the implementation plan in #5926.
