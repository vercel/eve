---
"eve": minor
---

Call `tools.eve__subscribe` inside a `workflow({ mode: "execute", tools: true })` program to register subscriptions alongside other tool calls.

The root agent must have access to `eve__subscribe`, and the same approval and authorization checks apply as for direct calls.
