---
"eve": patch
---

Run each authored schedule tick once across all `eve start` processes that share a `@workflow/world-postgres` database, instead of once per process.

A new `eve.schedule_ticks` table holds the locks. Falls back to previous behavior on permission issues. Vercel and the local world are unchanged.
