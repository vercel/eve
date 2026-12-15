---
"@eve/board": patch
---

Defer `board__read`, `board__reply`, `board__post`, and `board__react` behind `eve__search` outside board sessions while keeping them eager in board sessions, and offer `board__no_reply` only in board sessions.

Agents that relied on `board__no_reply` to stay silent in non-board channels (such as Slack or schedules) should register `eve/tools/no_reply` directly.
