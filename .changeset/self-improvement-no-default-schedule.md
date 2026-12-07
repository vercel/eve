---
"@eve/self-improvement": minor
---

Remove the built-in daily schedule and the `cron` and `timezone` options, so nothing runs until an authorized person asks.

After an ad-hoc run, the agent offers to set up a recurring personal schedule and, in chat channels like Slack, asks where results should go. `doctor` replaces the scheduled-occurrence and schedule-configuration checks with `last completed cycle`, which reports how long ago a cycle completed and fails in ship mode after 48 hours without one, and the app schedule identity can no longer start or continue cycles.

Expired telemetry is purged at most hourly while observations are written, so retention holds without a schedule. Every cycle's own session and its delegated work are excluded from the next window's evidence.
