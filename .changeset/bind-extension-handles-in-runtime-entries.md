---
"eve": patch
---

Bind mounted extension handles in generated runtime entry chunks so root channels that import extension helpers or subpaths read the mounted config on cold ingress before the agent entry loads.
