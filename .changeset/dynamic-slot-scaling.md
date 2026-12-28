---
"eve": patch
---

Reduce per-step CPU overhead for agents with many dynamic tools and instructions by batching dynamic slot state updates, reusing per-step frame and digest caches, and eliminating quadratic collection copying.
