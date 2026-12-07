---
"eve": patch
---

Coalesce `model.requested` and `model.started` into a single session stream write on non-compacting steps.

When no `model.requested` hook or channel handler is registered, `model.requested` is now published after tool and prompt preparation alongside `model.started` (or immediately before compaction opens when compaction triggers).
