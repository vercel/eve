---
"eve": patch
---

Retry transient registry and network errors when pulling Docker sandbox base images, skipping retries if another process has already pulled the image locally.
