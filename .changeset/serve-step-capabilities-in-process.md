---
"eve": patch
---

Fix `"use step"` helpers called from a `serve` workflow tool under `eve dev` and in-process evals, so `ctx.getSandbox()`, `ctx.getToken()`, and `ctx.to()` work for each call the task receives, as they do after `eve build`.

Thanks @tejaskash for the report and plan in [#8491](https://github.com/vercel/eve/issues/8491).
