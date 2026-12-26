---
"@eve/board": patch
---

Always offer `complete_task`, `block_task`, `fail_task`, and `release_task` and validate task claim state when called, allowing sessions woken with a multi-tenant task claim to release the task before the turn ends without re-waking the same profile.
