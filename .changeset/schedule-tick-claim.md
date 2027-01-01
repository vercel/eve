---
"eve": patch
---

Run each authored schedule tick once across all `eve start` processes that share a `@workflow/world-postgres` database, instead of once per process.

Before a tick fires, each process claims it in a new `eve.schedule_ticks` table, keyed on the job prefix, agent, schedule, and the tick's scheduled time from the cron expression, and only the winner fires it. Scheduled agents no longer need to run schedules on a single replica on this world. If the database role can't create the `eve` schema, eve logs a warning and every process fires each tick, as before. Vercel and the local world are unchanged, and other worlds keep firing in every process that runs schedules. A process on an earlier eve doesn't claim ticks, so during a rolling upgrade both versions can fire the same tick.
