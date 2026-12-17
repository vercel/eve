---
"eve": patch
---

Answer a Slack @mention from its `message` event when Slack never delivers the matching `app_mention`.

Slack sends both a `message` and an `app_mention` event for a message that mentions the bot, but not always both. Until now the channel skipped the `message` event and waited for the `app_mention`, so a missing `app_mention` dropped the mention with no reply. Both events now reach the mention hook (`onAppMention`, or `onMessage` with `isBotMentioned()` true), and their deliveries share one idempotency key built from the channel and message `ts`, so only the first starts a turn. An instance that already took one of the two skips the other before the hook runs. Only the message's own text counts as a mention, so sharing or unfurling an older mention doesn't trigger one, and a DM's `message` event never does, so bot DMs stay filtered. When an idle session ignores a delivery, such as a duplicate that arrives after the turn ended, eve now hides the `Thinking...` status that `received` set.
