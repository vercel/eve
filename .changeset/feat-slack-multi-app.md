---
"eve": minor
---

Retain receiving Slack app identity (`appId`) across `SlackBotTokenContext`, persisted session state, private file fetches, and interaction callbacks, and add opt-in `multiApp: true` on `slackChannel()` to scope continuation tokens and event deduplication by `(appId, installationTeamId)`.

Thanks @mmahalwy (#4658).
