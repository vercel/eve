---
"eve": patch
---

Skip uninstalled optional dependencies and optional peer dependencies listed in a mounted extension's `externalDependencies` during discovery, so `eve eval`, `eve dev`, and `eve build` succeed when optional extension drivers such as `pg` are not installed while still tracing them when installed.

Thanks @tayzlor for reporting this in #7091.
