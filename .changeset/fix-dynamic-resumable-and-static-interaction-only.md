---
"eve": patch
---

Keep dynamically returned built-in resumable tools (`askQuestion`, `sleep`, `bash`, and Code Mode `workflow()`) resuming and cancelling cleanly if `defineDynamic()` stops returning them or across cold wakes, preserve agent-level approval exemptions on static and metadata-only `askQuestion`, `sleep`, and `noReply` tools, and restore static workflow-tool name collision checks for dynamic tools.
