---
"eve": minor
---

Add `defineDynamic()` support for `webSearch()`, a URL admission and seen-URL exfiltration guard (`urlPolicy` / `seenUrls()`) aware of `eve.imported` and `<slack_thread_context>`, and optional provider-backed `createWebFetch()` (`"exa"` and custom providers with multi-URL batching and prompt-focused summaries).
