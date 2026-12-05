---
"eve": patch
---

`eve__task_wait` now waits for every running task by default, so a parent that fans out tasks wakes once with all results instead of once per result, and accepts `mode: "any"` to return at the first result.
