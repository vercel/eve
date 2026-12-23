---
"eve": minor
---

Add a `sessionKey` resolver option to `telegramChannel()`, `slackChannel()`, and `teamsChannel()`, add a `continuationToken` override to `chatSdkChannel()` sends, responds, and proactive receives, and carry resolved continuation tokens on HITL cards so button clicks and sign-in callbacks route back to custom-keyed sessions.

Thanks @ishaan812 (#671).
