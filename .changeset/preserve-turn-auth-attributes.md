---
"eve": minor
---

Add `preserveAuthAttributes` to `defineChannel()` and `slackChannel()` so channels can opt specific ephemeral `SessionAuthContext.attributes` keys into carrying forward across same-principal steering and coalesced deliveries, defaulting `slackChannel()` to `["action_token"]` and populating `action_token` on Slack's inbound default auth.
