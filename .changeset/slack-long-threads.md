---
"eve": patch
---

Paginate `SlackThread.refresh()` across `conversations.replies` pages so `recentMessages`, `loadThreadContextMessages()`, and `threadContext` retain up to 600 messages (the newest in threads up to 2,400 replies) instead of stopping at the first 50.
