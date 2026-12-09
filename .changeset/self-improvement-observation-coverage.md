---
"@eve/self-improvement": patch
---

Read the newest 10,000 observations in a window instead of the oldest, and report why turn telemetry is incomplete.

When a window holds more observations than the cap, the evidence now names how many were read and the oldest time covered. When observation reads fail, it counts each failure by error type (for example `BlobServiceRateLimited`, `missing body`, or `unmatched body`), and the Blob store logs one content-free warning with those counts and the read duration.
