---
"eve": minor
---

Add an optional `idempotencyKey` to `ScheduleClient.create()` and export `ScheduleAlreadyExistsError` from `eve/schedules` so callers can enforce atomic at-most-one schedule creation across concurrent workers and lost-response retries.
