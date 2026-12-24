---
"eve": patch
---

Use a shallow session-view copy during channel batch dispatch so unchanged rows keep their object identity and hit the snapshot cache.

Thanks @ahmedessouaied for benchmarking and proposing this in #8125.
