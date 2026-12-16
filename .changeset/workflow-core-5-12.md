---
"eve": patch
---

Update eve's bundled Workflow SDK to `@workflow/core` 5.12.0, so a run cancelled while one of its deliveries is in flight no longer logs `Error while running workflow`.

eve's optional `@workflow/world-postgres` peer now accepts 5.8.0 (`>=5.5.0 <5.9.0`).
