---
"eve": patch
---

Stream eligible JSON turns inline on `POST` in `eve/client`, reset stream reconnect backoff on progress records, retain the owning `Response` on `OpenedStream` so Node 26/Undici garbage collection does not cancel unread streams early, and scope `session.cancel({ turnId })` to a single turn.
