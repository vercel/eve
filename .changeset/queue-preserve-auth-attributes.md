---
"eve": minor
---

Accept `preserveAuthAttributes` on `telegramChannel()`, `teamsChannel()`, and `chatSdkChannel()`, defaulting to `["message_id"]` on Telegram and `["activity_id"]` on Teams, so `turnPolicy: "queue"` combines one person's waiting messages into a single turn instead of running one turn per message.
