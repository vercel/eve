---
"eve": patch
---

Contain eval reporter failures, fix eval session usage and count aggregation on re-attach and replay, bound OpenTelemetry span tracking and log event attributes, and migrate internal mock language models to AI SDK v4.

`runEvals` now writes run artifacts before draining reporter callbacks and isolates rejections in `reporterQueue` and `onRunComplete` while keeping `onRunStart` fail-fast. `combineDerivedFacts` computes usage, message counts, and reasoning block counts from deduplicated per-session events so re-attached sessions do not lose earlier usage and overlapping replays do not double-count messages. OpenTelemetry instrumentation bounds tracked step and model spans with turn/session sweeps, bounds log fields attached to span events, delegates `vercel.session_id` on direct tool spans to `eveOutputMapping()`, and isolates `session.auth` and `session.parent` across `runtimeContext` resolvers. Internal bootstrap and runtime mock models now use `MockLanguageModelV4`.
