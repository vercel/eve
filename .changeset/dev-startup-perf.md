---
"eve": patch
---

Speed up `eve dev` startup and hot-reload latency by gating early requests behind `serverReady`, loading prebuilt `self` development extension modules directly from `dist/`, and deferring heavy runtime, instrumentation, and CLI imports until first use.
