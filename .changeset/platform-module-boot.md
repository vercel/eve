---
"eve": patch
---

Load `agent/platform.ts` in production builds and select it as the process platform before instrumentation and the server start, instead of failing the build.
