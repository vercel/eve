---
"eve": minor
---

Set how long eve waits for an MCP connection to list its tools or events with the new `listingTimeoutMs` option on `defineMcpClientConnection`.

The default stays 10 seconds, and values up to 120 seconds are accepted, so a server that cold-starts can finish answering `tools/list` or `events/list`.
