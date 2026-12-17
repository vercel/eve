---
"eve": minor
---

Add a shared `origin_principal`, `origin_principal_kind` and `origin_hops` session auth contract, with `readSessionOrigin` and `sessionOriginAttributes` helpers on `eve/internal/channels`.

Channel address deliveries now drop a wake whose origin has already made 8 agent-to-agent hops (configurable with `maxOriginHops`), log it and start no session or turn.
