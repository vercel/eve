---
"@eve/board": minor
---

`@eve/board` now separates task-claim authorization (`authorizeClaim`) from watch administration (`authorize`), supports updating watches in place via `watch({ id, ... })`, allows `release_task` on any held task, exposes `heldBoardTask(ctx)` from `@eve/board/channel`, and records `schedule_id` and `self_schedule` attributes on board wake auth.

`authorize` now runs only for watch administration (`"watch"`, `"watches"`, and `"unwatch"`), removing `"claim_task"` from `BoardAuthorizeAction` and `taskId` from `BoardAuthorizeRequest`. Move any `claim_task`-specific authorization logic from `authorize` to `authorizeClaim`.
