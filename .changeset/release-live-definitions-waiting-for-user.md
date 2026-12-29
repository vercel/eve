---
"eve": patch
---

Release a session's live dynamic definitions when its turn pauses to wait for the user, and stop each evaluation of a dynamic definition from keeping the previous one reachable. A session waiting at `ask_question` or an approval no longer holds memory that grows with the turn's model calls; its dynamic definitions run once more when the answer arrives.
