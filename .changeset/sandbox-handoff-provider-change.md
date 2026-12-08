---
"eve": patch
---

Idle sessions now move to a new deployment after a sandbox provider or state protocol change, such as switching from `DefaultSandbox` to `VercelSandbox`, and continue in a fresh sandbox on their next sandbox access.

Thanks @coygeek for reporting this in #6132.
