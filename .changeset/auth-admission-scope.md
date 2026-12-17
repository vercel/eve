---
"eve": patch
---

Add an optional `scope` to `SessionAuthContext` so a channel can keep deliveries of one principal apart without changing who the principal is.

Deliveries with the same principal but a different scope never steer into the same running turn, never merge into one batch, and never replace the scope of a running turn, including under `principalPolicy: "retain"`. The principal, the recorded caller and `steeredBy` stay exactly the verified caller's. Deliveries without a scope behave as before.

Stale answers delivered from another scope of the same principal are no longer converted into input of a running turn.
