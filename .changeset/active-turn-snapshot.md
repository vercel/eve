---
"eve": minor
---

Add read-only, server-side `ActiveTurnSnapshot` inspection via `Session.getTurnState()` and `ctx.activeTurn()` so channel hooks can check whether a turn is active, who started or steered it, and what waits or background tasks are open without waking the session.
