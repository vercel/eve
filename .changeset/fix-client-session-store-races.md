---
"eve": minor
---

Fix client `SessionStore` detach/release races, `onError` suppression after historical failed turns, and incremental `Conversation` turn invalidation; forward root stream `$eve: "position"` markers to `streamIndex`; add `redirect` and `operationId` options on `SessionStore` and framework bindings, `idempotencyKey` and `metadata` on `SendTurnOptions`, and `headersTimeoutMs` and `maxConsecutiveDisconnects` on `ReconnectOptions`.
