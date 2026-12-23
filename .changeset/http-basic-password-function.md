---
"eve": minor
---

Let inbound `httpBasic()` from `eve/channels/auth` take a password function that is read on each request, like outbound `httpBasic()`.

A function that throws, rejects, or returns an empty value refuses the request and logs the misconfiguration once.
