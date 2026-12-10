---
"@eve/self-improvement": minor
---

Categorize failed tool calls by default, so findings say what kind of failure happened without host classification code.

Every failed or degraded call now gets an `errorCategory` inferred from its shell exit code, HTTP status or error text, an `httpStatus` when the text names one, an `errorShape` HMAC that groups unknown errors without storing their text, and a `failure` signature that ties the category to the command, such as `gh run view:not_found` or `weather.forecast:rate_limit`. Values from `telemetry.classify` still win, except an `errorCategory` of `other`, which counts as unset. A cycle adds an evidence reason when a quarter or more of the window's failures have no category, listing the most common unknown shapes.
