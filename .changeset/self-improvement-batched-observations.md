---
"@eve/self-improvement": minor
---

Write each telemetry flush as one batch instead of one record per tool call, so a busy agent no longer writes two Blob objects for every call.

The Blob store groups a flush by UTC hour and writes one object and one index marker per group. The Postgres store inserts a flush with one statement. Reads accept both batches and existing single-observation objects, so stored telemetry stays readable while it expires. A window now reads up to 50,000 observations from at most 10,000 stored objects, newest first.
