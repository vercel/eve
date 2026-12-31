---
"@eve/board": minor
---

Add the `cancel_task` tool so agents can cancel open (`waiting`, `ready`, `blocked`, `claimed`, or `failed`) board tasks by ID with a reason within their authorized channel scope, handling already-terminal tasks idempotently.
