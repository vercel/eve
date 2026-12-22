---
"eve": patch
---

Share Slack Web API HTTP 429 cooldowns per method and installation across `slackChannel()` traffic, and fail fast without retrying throttled status writes (`assistant.threads.setStatus`, `agents.sessions.setStatus`).
