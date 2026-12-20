---
"eve": minor
---

Add a composable `status(ctx, next)` hook to `SlackRenderer` so apps can control thread typing indicators (`assistant.threads.setStatus`) and Agent Session lifecycle status (`agents.sessions.setStatus`) independently per turn.
