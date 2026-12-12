---
"eve": patch
---

Persist channel-route turn and session state durably in `SessionStorage` across workers, preserve active turn `uploadPolicy` across slices, harden mixed answer/message admission against principal smuggling, and resolve history-seeded channel sessions across cold restarts.
