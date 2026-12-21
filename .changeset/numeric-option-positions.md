---
"eve": patch
---

Text replies to select questions no longer treat a typed number as an option position when the options are themselves named by numbers (so `3` among `1`, `2`, `5` no longer picks `5`), and positions are read only from plain digits (`4.0`, `+4`, `0x4`, `4e0` no longer count). Such option lists are rendered with bullets instead of numbers.
