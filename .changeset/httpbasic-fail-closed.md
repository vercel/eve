---
"eve": patch
---

`httpBasic()` and `verifyHttpBasic()` now reject every credential when the configured username or password is empty or whitespace, such as an unset environment variable, and `httpBasic()` logs a configuration error instead of accepting an empty Basic credential.
