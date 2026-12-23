---
"eve": minor
---

Extend `sessionKey` on `slackChannel()` and `teamsChannel()` with built-in presets: `"speaker"` isolates shared-thread history per user, and `{ personal: "message" }` on Teams starts a fresh session per 1:1 personal message while routing HITL card callbacks back to the originating session.
