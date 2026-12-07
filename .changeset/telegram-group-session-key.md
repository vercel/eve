---
"eve": patch
---

Telegram group mentions, replies, and button presses now share one session per chat or forum topic.

Each sign-in is private to its requester, and replies and button presses on proactive messages can still reach an explicitly targeted session. Existing message-anchored group sessions are not resumed automatically.

Thanks @Lukavyi for reporting this in #874 and proposing the original implementation in #3020.
