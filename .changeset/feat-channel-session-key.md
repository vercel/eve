---
"eve": minor
---

Add a `sessionKey` resolver option to `telegramChannel()`, `slackChannel()`, and `teamsChannel()`, add a `continuationToken` override to `chatSdkChannel()`, carry resolved continuation tokens on HITL cards within Slack's 255-character `action_id` budget, and pass Slack's receiving `appId` into `botToken` resolution, channel state, and internal cache and deduplication keys.

Thanks @ishaan812 (#671) and @mmahalwy (#4658).
