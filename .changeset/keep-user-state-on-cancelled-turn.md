---
"eve": patch
---

Preserve `defineState` updates written before a turn is cancelled mid-step so `turn.settled` hooks and subsequent turns observe them.
