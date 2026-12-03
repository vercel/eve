---
"eve": minor
---

Set `experimental.compaction` in `agent.ts` to replace how eve compacts the history.

The API is experimental and can change in any release.

`eve/experimental/compaction` exports `defaultCompaction()`, eve's default compaction, `textCompaction()` and `withoutInjected()`. A strategy is one function `(ctx, below)` that eve asks before every model call, and when a client calls `session.compact()`. It reads `ctx.history`, `ctx.tokens`, `ctx.requested` and `ctx.overflow`, decides whether the history is due, and returns the history to keep, or `undefined` to keep it. It can rewrite the history with `ctx.call()` model calls. `below()` runs eve's own compaction with the agent's `compaction` options, so a strategy can fall back to it when it fails. A request the provider rejects as too long compacts and retries once, with or without a strategy; a strategy sees it as `ctx.overflow`.
