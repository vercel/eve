---
"@eve/self-improvement": minor
---

Remove the built-in daily schedule and the `cron` and `timezone` options, so nothing runs until an authorized person asks.

After an ad-hoc run, the agent offers to set up a recurring personal schedule and, in chat channels like Slack, asks where results should go. `doctor` replaces the scheduled-occurrence and schedule-configuration checks with `first completed cycle`, and the app schedule identity can no longer start or continue cycles.
