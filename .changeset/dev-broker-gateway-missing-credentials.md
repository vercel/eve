---
"eve": patch
---

Classify missing AI Gateway credentials in `eve dev` as `gateway-auth-missing-credentials` without retrying instead of reporting a generic `/login` reconnection error.

Thanks @chrisohalloran for reporting this in #6574.
