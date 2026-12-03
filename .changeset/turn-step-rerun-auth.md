---
"eve": patch
---

Preserve the turn caller and turn-boundary state when a retried turn step folds orphaned stream events from an interrupted attempt, preventing false cross-principal rejections and stale principal retention on reruns.

Thanks @isaacharrisholt for reporting this in #6940.
