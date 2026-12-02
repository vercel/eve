---
"eve": patch
---

Authenticate GitHub repository lookups and checkouts with a configured `installationToken` when `installationId` is omitted, so proactive sends to private repositories succeed without supplying an installation ID.

Thanks @coygeek for reporting this in #6128.
