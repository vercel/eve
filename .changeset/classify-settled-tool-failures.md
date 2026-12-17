---
"@eve/self-improvement": minor
---

Classify failed tool calls from structured diagnostics and rank recurring gaps in failure attribution.

Use `toolFailureCategory` from `@eve/self-improvement/telemetry` to label failures before a tool adapter replaces the original error. Cycle reports now include `failureCoverage` counts when tools fail. The comparison measures how often the structured and message-based classifiers disagree on the same calls. A `classification` finding can prompt an investigation of a missing diagnostic without treating an unknown cause as a tool defect.
