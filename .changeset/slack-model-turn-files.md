---
"eve": minor
---

`slackModelTurn()` now returns `content`, the message followed by the files the Slack channel sends with it, from the message's `attachments` or, for a mention in a thread, from `thread.lookBackMessages`.

Add `parseSlackThreadMessage()` to `eve/channels/slack` to read a raw Slack message, including its Block Kit blocks, the way the channel reads a thread.
