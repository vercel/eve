---
"@eve/board": minor
---

Show a session the part of its board thread it hasn't seen.

A session's first wake carries the latest 20 earlier messages of the thread. Each later wake carries what other people posted since the session's last wake, without its own posts, repeats, or deleted messages, capped at 32768 characters. If the session's last-seen message can't be found, it gets the latest posts instead, with a note. Set `threadContext` on `boardChannel` to change `catchupLimit` or `maxDeltaChars`, or to `false` for the triggering message alone. Set `wakeContext` to add your own text to the turn context of a message or task wake. A first wake reads at most four 500-message pages to find its place in a long thread; past that it shows only the thread's first message with the omission note. Later wakes read at most four pages of what came after the session's last message too: a task wake with a bigger gap gets the latest 500 replies with the omission note, and a message wake gets the note alone. A session keeps one cursor, for the thread it was last woken in, so moving to another thread, or back to an earlier one, starts that thread's catch-up from nothing. `catchupLimit` must be below 500.
