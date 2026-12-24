---
"eve": patch
---

Keep sessions open when a provider returns an authentication, billing, or 4xx model error, failing only the turn and escalating to `session.ended` after four consecutive failed turns.

Thanks @ycarmel and @zackleman for reporting this in #2320.
