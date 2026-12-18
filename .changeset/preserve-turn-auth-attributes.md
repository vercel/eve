---
"eve": minor
---

Add `preserveAuthAttributes` to `defineChannel()` so channels can opt specific ephemeral `SessionAuthContext.attributes` keys into carrying forward across same-principal steering and coalesced deliveries, and opt `slackChannel()` into preserving `action_token` (plus populate `action_token` on Slack's inbound default auth).
