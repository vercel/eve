---
"eve": patch
---

Keep a session caller's auth attributes current when the same principal answers an approval, and rebuild a dynamic model's or tool's code when the caller's auth changed since it was built, so credentials read from `ctx.session.auth.current.attributes` are not stale.
