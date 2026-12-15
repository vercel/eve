---
"eve": patch
---

Paginate `SlackThread.refresh()` across up to 12 `conversations.replies` pages so `recentMessages`, `loadThreadContextMessages()`, and `threadContext` retain the newest 50 messages while preserving the thread starter in `listParticipants()` and caching the window-start cursor for single-call subsequent refreshes.
