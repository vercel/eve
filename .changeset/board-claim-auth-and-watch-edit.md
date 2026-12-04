---
"@eve/board": minor
---

`@eve/board` now separates task-claim and check-in schedule authorization (`authorizeClaim`) from watch administration (`authorize`), supports updating watches in place via `watch({ id, ... })`, gates board `schedule` under `authorizeClaim` and its default policy, and records `schedule_id` and `self_schedule` attributes on board wake auth.

`authorize` no longer runs for `claim_task` at all (`"claim_task"` is removed from `BoardAuthorizeAction` and `taskId` from `BoardAuthorizeRequest`). Any mount relying on `authorize` to restrict `claim_task` must also configure `authorizeClaim`; otherwise `claim_task` (and board `schedule`) fall back to the default policy.
