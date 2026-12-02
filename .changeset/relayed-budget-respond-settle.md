---
"eve": patch
---

Fix `respond()` hanging on already-settled relayed or budget interactions and prevent `turn.paused` from settling a delivery early while a task-owned relayed response is still awaiting child admission.

Thanks @gmstevenson for reporting this in #6523.
