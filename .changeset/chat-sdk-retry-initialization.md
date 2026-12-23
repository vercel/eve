---
"eve": patch
---

Retry Chat SDK initialization on the next `chatSdkChannel` webhook after an adapter's `initialize()` fails, instead of rejecting every later webhook with the cached failure.
