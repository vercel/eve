---
"eve": patch
---

Apply `build.externalDependencies` from `agent.ts` when compiling authored modules so packages with native addons imported through workspace packages stay external during `eve build` and `eve dev`.
