---
"@eve/board": minor
---

Add optional `multiTenant.resolveReaction` to wake resolved sessions on `reaction.added` board events with reactor-attributed auth and self-reaction suppression.

`BoardReactionMatch` and `BoardReactionResolver` are exported from `@eve/board/channel`. Without `resolveReaction`, `reaction.added` events continue to be skipped, keeping `BoardResolveMatch` backwards-compatible.
