---
"eve": minor
---

Set `maxStepsPerSlice` on `kv()` and `memory()` to reduce storage writes by running multiple model steps in one execution slice.

The default remains one step per slice, and tool-start checkpoints and approval pauses still apply.
