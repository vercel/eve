---
"eve": patch
---

`eve info --json` now emits a structured `failed` inspection object and updates `.eve/discovery/diagnostics.json` (clearing stale compiled artifacts) when an authored module fails to load or validate, while preserving its nonzero exit status and stderr error.

Thanks @coygeek for reporting this in #6116.
