---
"@eve/self-improvement": minor
---

Pass a failed call's error message to `telemetry.classify`, and count only trace turns that started inside the analyzed window.

`ToolCallFacts.error` now carries `message`, so a host can derive a content-free category, such as a provider's rate-limit or missing-scope error, when a tool reports only a generic code like `ACTION_RESULT_FAILED`. The message is never stored. Trace aggregates used to count every turn in each run's session, including turns before the window, which inflated trace findings beside the window's own observations.
