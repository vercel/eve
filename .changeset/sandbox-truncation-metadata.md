---
"eve": patch
---

Sandbox output truncation no longer splits a surrogate pair when capping long lines, so capped emoji-heavy output stays valid UTF-8 instead of gaining replacement characters.

Internally, a new `truncateWithMetadata` helper returns the truncated text together with `truncated`, `originalBytes`, and `keptBytes`, and honors explicit byte and line budgets (including zero) without changing `truncateHead` or `truncateTail`.
