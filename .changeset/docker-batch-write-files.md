---
"eve": patch
---

The Docker sandbox provider now batches `writeFiles()` into chunked `docker exec` calls instead of spawning one container process per file.
