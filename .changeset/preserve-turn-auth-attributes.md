---
"eve": patch
---

Preserve existing `SessionAuthContext` attributes when a same-principal steering message or coalesced delivery omits them (such as Slack's `action_token` on unmentioned replies and message edits).
