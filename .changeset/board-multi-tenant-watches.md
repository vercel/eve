---
"@eve/board": minor
---

Add `multiTenant.watches` so a multi-tenant host keeps each board's watch instructions and owners in its own store, and the built-in `watch`, `watches` and `unwatch` tools work on tenant boards.

With a store set, eve never reads, writes or locks the `eve-config/watches` channel and asks for no grant on it. Watch IDs stay the short `w-<6 characters>` form. The creating caller's principal owns each watch, so another caller can't update or remove it, and `watches` lists only the caller's own. A store error fails the call instead of reading as an empty list. A match on a stored watch carries that watch's instructions into the turn, including when `multiTenant.resolve` chooses the sessions, and `resolve` receives the matched `watch` with the `profile` of the session that created it. A stored watch that no longer exists is skipped. A store's optional `withLock` serializes changes to one board across instances; without it, eve serializes them inside one process.
