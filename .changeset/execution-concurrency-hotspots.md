---
"eve": patch
---

Reduce turn and tool-discovery latency by running catalog search sources, inbound history and message attachment staging, and denied-approval output projection concurrently, and by coalescing background tool detachment into a single session commit.
