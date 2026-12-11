---
"@eve/self-improvement": patch
---

Defer `@eve/self-improvement`'s root tools (`cycle`, `doctor`, `feedback`, `status`) and `coordinator` subagent behind `eve__search` so agents mounting the extension do not pay their tool-schema tokens on ordinary turns.
