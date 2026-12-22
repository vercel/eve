---
"eve": patch
---

Avoid repeating already-delivered messages in Slack thread context when follow-up messages arrive before the agent replies under `threadContext: { since: "last-agent-reply" }`.
