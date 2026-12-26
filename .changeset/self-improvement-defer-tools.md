---
"@eve/self-improvement": patch
---

Defer `@eve/self-improvement`'s operator tools (`cycle`, `doctor`, `status`) and `coordinator` subagent behind `eve__search` while keeping `feedback` eager, so agents mounting the extension do not pay maintenance tool-schema tokens on ordinary turns.
