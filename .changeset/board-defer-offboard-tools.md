---
"@eve/board": patch
---

Defer `board__read`, `board__reply`, `board__post`, and `board__react` behind `eve__search` and omit `board__no_reply` outside board sessions while keeping them eager in board sessions.
