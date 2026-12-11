---
"eve": patch
---

Keep sandbox output lines valid UTF-8 when the per-line length cap falls inside an emoji or other surrogate pair, and add an internal byte-budget truncation helper that cuts on code point boundaries and reports `truncated`, `originalBytes`, and `keptBytes`.
