---
"eve": minor
---

Pass the channel address a session was created with to `sessionAccess` as `channelAddress`.

eve records the address a channel creates a session with, once, and never updates it. It does not follow a later `continuation.alias()`, and a scheduled send carries a placeholder address, so a rule must deny any address it does not recognise. Sessions created before this change, sessions created without an address, and sessions whose address is not in the form `<channel>:<address>` have no `channelAddress`.
