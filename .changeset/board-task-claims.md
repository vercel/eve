---
"@eve/board": minor
---

Add `tasks`, `claim_task`, and `release_task`, and extend held-task renewal and settlement across all channels via extension state and hooks so eve agents can find, claim, work, and settle or release board tasks from any session, not only claim watches. `authorize` now also receives `claim_task` with `claimChannel` (and `taskId` when claiming by ID), and default authorization for watches and `claim_task` also denies `anonymous` callers.
