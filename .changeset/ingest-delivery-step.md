---
"eve": patch
---

Stop waiting subagent tasks on a follow-up message in the same step that routes the message to child sessions, so a retried model step can no longer roll back the stopped task.

The stopped-task note now stays with its queued follow-up, so it reaches the turn that takes the message even when the current turn ends first. `backcompat/superseded-tasks/` keeps reconciling interrupted checkpoints from the previous release for one release; delete it after that.
