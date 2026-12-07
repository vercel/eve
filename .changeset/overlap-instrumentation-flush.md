---
"eve": patch
---

Overlap instrumentation flushing with post-step teardown and run provider and OpenTelemetry flushes concurrently, flushing once per durable turn step instead of blocking after every model call.
