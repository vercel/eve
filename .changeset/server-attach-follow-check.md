---
"eve": patch
---

Make `sessions.attach(id).stream()` from `eve/server` reject stranded, expired, and unknown sessions up front when following, matching `attachSession(id).stream()` while leaving `follow: false` reads unchanged.

Thanks @carlosraphael for reporting this in #7013.
