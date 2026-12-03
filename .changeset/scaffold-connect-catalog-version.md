---
"eve": patch
---

Resolve the default `@vercel/connect` scaffold version from the workspace catalog (`2.9.2`) instead of hardcoding `2.7.0`, removing the `GHSA-mrhx-c7xc-m3w5` Zod audit chain from fresh `eve init` projects.

Thanks @coygeek for reporting this in #6123.
