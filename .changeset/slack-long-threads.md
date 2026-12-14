---
"eve": patch
---

Paginate `SlackThread.refresh()` across `conversations.replies` pages so `recentMessages`, `loadThreadContextMessages()`, and `threadContext` retain up to the newest 600 messages instead of stopping at the first 50.
