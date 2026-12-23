---
"eve": patch
---

Skip Slack code-channel origin context messages (`agent_channel_origin_context`) before authored `onMessage`, `onAppMention`, `onDirectMessage`, and `onMessageEdited` handlers when `codeChannels: true`.
