---
"eve": minor
---

Start and stop event subscriptions inside `workflow({ mode: "execute", tools: true })` programs with `tools.eve__subscribe` and `tools.eve__subscription_stop`.

The root agent must have access to the tools, and the same approval and authorization checks apply as for direct calls.
