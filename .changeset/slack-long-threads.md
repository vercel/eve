---
"eve": patch
---

Paginate `SlackThread.refresh()` across `conversations.replies` pages so `recentMessages`, `loadThreadContextMessages()`, and `threadContext` retain the newest 50 messages (in threads up to 2,400 replies) with a bounded in-process delta cache for subsequent refreshes.
