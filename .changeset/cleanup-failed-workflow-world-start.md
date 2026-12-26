---
"eve": patch
---

Close and unpublish a Workflow world when `world.start()` fails during `installWorkflowWorld()` so a partial start does not leak pools or leave a half-started world published globally.
