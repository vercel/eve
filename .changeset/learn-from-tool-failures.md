---
"@eve/self-improvement": minor
---

Group recurring tool failures, test possible causes against later sessions and let tools reject repeated invalid input before execution.

Use `toolFailure` and `guardToolInput` from `@eve/self-improvement/telemetry` for deterministic input validation. The guard is opt-in. `Report.failureCoverage.learning` separates blocked calls, unsuccessful retries and observed recoveries. A recovery now requires the next non-overlapping attempt with the same tool, caller and input to succeed in the same turn. Do not compare these counts with earlier same-tool success counts.

Changes based on inferred associations require a trusted `verification.recovery` challenge before they can be marked verified. Each new revision must retain earlier wins, address regressions and solve new cases. These changes still require human review.
