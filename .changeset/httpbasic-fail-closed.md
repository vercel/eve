---
"eve": patch
---

`httpBasic()` and `verifyHttpBasic()` reject requests when the configured username or password is unset, empty, whitespace-only, or not a string. `httpBasic()` logs the configuration error once on requests rather than throwing during app loading.
