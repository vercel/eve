---
"@eve/self-improvement": patch
---

Read Agent Runs traces through the public `agent-runs` endpoint with `trace=1`, so trace aggregates no longer fail with HTTP 404 on every run.

A trace too large to return whole (HTTP 413) is read by turn through its turn index and chunks instead of being counted as failed, and a rate-limited or unavailable read (HTTP 429 or 503) is retried once within the trace deadline.
