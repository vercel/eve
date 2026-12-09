---
"eve": patch
---

Reject remote-agent session and message requests with HTTP 400 when the callback hostname resolves to a blocked loopback, private, link-local, or reserved IP address, so callers fail immediately instead of hanging waiting for a refused callback.

Thanks @carlosraphael for reporting this in #6985.
