---
"eve": patch
---

Fix `eve build` failures on optional and transitive CommonJS dependencies when pnpm places its virtual store inside the app package.

Thanks @cfleissner-evisions for reporting this in #7812.
