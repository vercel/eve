---
"@eve/board": minor
---

Show a session the part of its board thread it hasn't seen.

A session's first wake carries the latest 20 earlier messages of the thread. Each later wake carries what other people posted since the session's last wake, without its own posts, repeats, or deleted messages, capped at 32768 characters. If the session's last-seen message can't be found, it gets the latest posts instead, with a note. Set `threadContext` on `boardChannel` to change `catchupLimit` or `maxDeltaChars`, or to `false` for the triggering message alone. Set `wakeContext` to add your own text to the turn context of a message or task wake.
