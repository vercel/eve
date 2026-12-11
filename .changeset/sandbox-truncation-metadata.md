---
"eve": patch
---

`web_fetch` now reports `truncated: true` when an over-long line is capped, and sandbox line caps no longer split a UTF-16 surrogate pair into a replacement character.
