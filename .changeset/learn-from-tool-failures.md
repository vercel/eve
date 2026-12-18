---
"@eve/self-improvement": minor
---

Group recurring tool failures, test possible causes against later sessions and let tools reject repeated invalid input before execution.

Use `toolFailure` and `guardToolInput` from `@eve/self-improvement/telemetry` for deterministic input validation. The guard is opt-in. `Report.failureCoverage.learning` separates blocked calls, unsuccessful retries and observed recoveries. A recovery now requires the next non-overlapping attempt with the same tool, caller and input to succeed in the same turn. Do not compare these counts with earlier same-tool success counts.

A trusted `verification.recovery` challenge now checks proposals based on inferred associations and later fixes for the same tool. Within ledger retention, each new experiment must preserve earlier wins across base changes and solve fresh cases. The host can supply an independent reference so the proposal must beat both alternatives. These changes still require human review.
