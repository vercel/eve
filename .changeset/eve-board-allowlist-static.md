---
"@eve/board": patch
---

Keep a `boards` map without `"*"` limited to the boards it lists instead of silently discovering every accessible team board.

Add `"*": true` (or a `"*"` object) to opt in to discovery next to listed boards, and note that `boards: {}` now fails config validation because it lists no board.
