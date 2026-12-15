---
"eve": patch
---

Defer route handler, workflow bundle, compiled agent entry, Vercel Workflow world, and optional OpenTelemetry imports until first use on Nitro production builds to reduce eager server module-init bytes and cold-start latency.
