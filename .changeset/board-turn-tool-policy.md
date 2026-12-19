---
"@eve/board": minor
---

Add `authorizeTools` to `@eve/board` so one lookup can decide which board tools a caller may use on a turn.

Return an allowlist of tool names mapped to `true` or a thread scope. Omitted tools are denied.
