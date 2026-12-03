---
"eve": minor
---

`VercelSandbox.environment()` and `open()` accept `credentials`, Vercel Sandbox's managed credentials.

Set `credentials: { npm: true }` on the environment so `prepare` and every session can install the team's private npm packages without the token entering the sandbox.
