---
"@eve/agent-desktop": minor
---

`@eve/agent-desktop` now drives a host desktop such as macOS and has a configurable per-call timeout.

Set `manageDesktop: false` and `display: null` to run `agent-desktop` without the Linux `DISPLAY` and accessibility environment; `manageDesktop: true` with `display: null` is rejected when the config is read. `callTimeoutMs` (default 300000, at most 2147483647) sets the budget for one tool call, and a timeout reports the configured budget.
