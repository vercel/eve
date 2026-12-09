---
"@eve/self-improvement": patch
---

Accept an analyst's `no-action` decision whatever the length of its reason, and name single-observation objects from before batching when they are skipped.

A `no-action` reason longer than 4,000 characters used to fail validation and fall through to the hypothesis schema, so the cycle was interrupted with an error about missing `hypothesis`, `change` and `regression` fields. The reason is now stored truncated to 4,000 characters, and an invalid `no-action` reply names its own problem.
