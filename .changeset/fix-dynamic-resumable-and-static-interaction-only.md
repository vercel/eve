---
"eve": patch
---

Keep dynamically returned built-in resumable tools (`askQuestion`, `sleep`, `bash`, and Code Mode `workflow()`) resuming, cancelling, and formatting output cleanly when `defineDynamic()` stops returning them or cannot rebuild across a cold wake.
