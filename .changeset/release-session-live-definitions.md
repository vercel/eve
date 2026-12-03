---
"eve": patch
---

Release cached live dynamic definition results when a session's turn settles, cancels, or ends instead of holding up to 1,024 idle sessions per process, and skip restore-mode re-evaluation at the start of a new turn.

Thanks @kba977 for reporting this and providing the reproduction and fix in #7089.
