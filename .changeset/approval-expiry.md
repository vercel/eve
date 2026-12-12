---
"eve": minor
---

Add an optional `expiresAfterMs` to tool and connection approvals so an unanswered approval settles as `expired`, its call is denied without running, and the turn continues instead of staying paused.

Expiry withdraws pending sign-ins for that approval's responses without affecting unrelated sign-ins.
