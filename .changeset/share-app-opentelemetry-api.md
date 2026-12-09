---
"eve": patch
---

Share the app's installed `@opentelemetry/api` package across eve's tracing runtime and OpenTelemetry pipeline instead of colliding with eve's vendored copy, so apps using `@opentelemetry/api` 1.10 (OpenTelemetry JS SDK 3) start and record telemetry cleanly.

Thanks @ahcarpenter for reporting this in #6934.
