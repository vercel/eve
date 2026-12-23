---
"eve": minor
---

Add opt-in `sessionScope: "speaker"` to `slackChannel()` and `teamsChannel()` to isolate session history per user in shared threads, and add `personalSessionMode: "message"` to `teamsChannel()` to start a fresh session per 1:1 personal message while routing HITL card callbacks back to the originating session.
