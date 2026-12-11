---
"eve": patch
---

Keep sandbox tool output well-formed when a long line is capped in the middle of an emoji or other surrogate pair.

Truncated `bash`, `web_fetch`, and sandbox preparation output now counts line separators exactly, so text that fills the 50 KB budget exactly is no longer cut by one line.
