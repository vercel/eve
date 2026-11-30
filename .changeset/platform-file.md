---
"eve": minor
---

Add the experimental `agent/platform.ts` convention and `eve/platform` API (`experimental_definePlatform`, `experimental_store`, `experimental_memory`, `experimental_workflow`, `experimental_engine`, `experimental_runSession`, `experimental_vercel`, and `experimental_createHandler`/`experimental_wakeSession` from `eve:app`) so an eve application can run on any host, runtime, or durable engine without modifying eve.

Also add `runtime`, `memory`, `cpus`, and `pidsLimit` options to `DockerSandbox`.
