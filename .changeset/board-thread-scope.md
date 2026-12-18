---
"@eve/board": minor
---

Add thread-level scoping via `BoardToolScope` returns from `authorizeTool` and support `profile: null` to write as the deployment principal with no profile.

When `authorizeTool` returns a `BoardToolScope` (`thread`, optional `board`, and optional `attachments`), thread-targeted tools (`read`, `reply`, `note`, `react`, `label`, `schedule`, and `schedules`) are confined to that exact thread and board, blocking link/channel reads and disallowed attachments, while non-thread board tools fail closed.
