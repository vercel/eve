---
"eve": minor
"@vercel/agent-runs": minor
---

Export pure-data `otel()` from `eve/instrumentation` without loading `@vercel/otel`, support passing a custom `tracerProvider`, keep active tool spans recording inside `defineTool`, and add configurable `createContentSerializer` limits so destinations can disable the 256K content attribute cap.
