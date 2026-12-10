---
"eve": patch
---

Start the `withEve` dev server on Node.js when Next.js runs under `bun --bun`, so `bun --bun next dev` serves the agent instead of the dev server exiting at startup.

The eve CLI now also fails with a clear message when Bun runs it directly. Thanks @haydenbleasel for reporting this in #101.
