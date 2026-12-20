---
"eve": patch
---

Fix client `SessionStore` detach/release races during in-flight sends and control commands, forward root stream `$eve: "position"` markers to `streamIndex`, and fix incremental `Conversation` turn invalidation for `scope.runId` and preview tool calls.
