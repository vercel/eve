---
"eve": patch
---

Emit a complete NDJSON stream on stdout for `eve add --non-interactive` by silencing registry installer output, serializing setup progress and facts as JSON events, and writing `blocked`, `failed`, and `cancelled` events to stdout instead of stderr.

Thanks @coygeek for reporting this in #6122.
