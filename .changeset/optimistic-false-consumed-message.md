---
"eve": patch
---

Show a consumed user message in `SessionStore` and `useEveAgent` snapshots with `optimistic: false` while its POST acknowledgement is still pending, and keep the message's id stable when the acknowledgement arrives.

Thanks @JackD111 for reporting this with a reproduction in #8325.
