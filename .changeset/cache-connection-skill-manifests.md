---
"eve": patch
---

MCP connections reuse unexpired skill manifests for the same caller and credentials, so loading a discovered skill or its references needs fewer requests.

File contents still come from the server on each read.
