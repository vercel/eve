---
"@eve/self-improvement": minor
---

Write each telemetry flush as one batch instead of one record per tool call, so a busy agent no longer writes two Blob objects for every call.

`Storage` now requires `observeMany()`. The Blob store groups a flush by UTC hour and writes one object and one index marker per group, and the Postgres store inserts a flush with one statement. A failed flush is reported as one unit. Earlier single-observation Blob objects are no longer read. A window now reads up to 50,000 observations from at most 10,000 stored objects, newest first.
