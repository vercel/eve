---
"eve": patch
---

Bind mounted extension configuration for `"use step"` helpers even when `defineExtension` shares a module with other extension entries or is re-exported from a build chunk, instead of falling back to schema defaults.

Thanks @carlosraphael for reporting this in #6943.
