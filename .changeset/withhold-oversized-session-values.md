---
"eve": patch
---

Withhold oversized inline values on `call.requested`, `call.settled`, and `content.completed` facts and drop oversized progress lines instead of failing commits with `SessionLineTooLargeError`.
