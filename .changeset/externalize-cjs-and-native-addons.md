---
"eve": patch
---

Externalize CommonJS dependencies, native `.node` addons, and `build.externalDependencies` from `agent.ts` during compile-time agent manifest bundling so packages with optional native bindings (such as `mongodb`) load without bundler errors.
