---
"eve": patch
---

Stop deep-cloning frozen `sessionState` and `serializedContext` on every step in `withSessionStateDelta`, letting step diffs skip unchanged subtrees by reference while thawing only channel state and accessed `defineState` slots.
