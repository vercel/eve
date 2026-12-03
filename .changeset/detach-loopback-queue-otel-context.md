---
"eve": patch
---

Detach local Workflow loopback queue deliveries from the caller's active OpenTelemetry span so instrumented `fetch` calls no longer emit `Operation attempted on ended Span` warnings after the enqueueing request ends.

Thanks @tejasnafde for reporting this in #776.
