---
"eve": patch
---

Task and subagent turns run fewer durable workflow steps by stamping wait start times on paused steps and folding immediate dispatch publication into the next turn step.

An `eve__task_wait` timeout now counts from when the turn paused, so it includes the time spent dispatching that turn's tasks. Self-hosted and local worlds that upgrade eve in place should let in-progress turns finish before upgrading: a turn that was mid-step under the previous version replays a different step order. Vercel deployments are unaffected because runs stay on their deployment and only move between deployments while idle.
