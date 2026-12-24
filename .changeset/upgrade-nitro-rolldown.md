---
"eve": patch
---

Upgrade the production server host to Nitro 3.0.26122300 (with H3 2.1 and srvx 1.0.11) and Rolldown 1.6.0 for faster request handling, lower build memory usage, native WebSocket upgrade rejection on non-WebSocket routes, and graceful scheduled-task shutdown.

Plain HTTP requests to WebSocket-only channel routes now return `404` in production, matching `eve dev`.
