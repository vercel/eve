---
"eve": patch
---

Keep installed ES module packages external during compile-time authored-module loading when they are imported through workspace source outside the entry package root, avoiding redundant bundling and re-evaluation across mounted extension modules.

Thanks @dretanacr for reporting this in #6573.
