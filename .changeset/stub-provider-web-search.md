---
"eve": minor
---

Evals can now stub the built-in `web_search` tool.

With a `web_search` rule, eve gives the model a `web_search` tool that takes `{ query: string }` and returns the rule's outcome. The model provider never runs a search, with AI Gateway or with a direct provider model. A `web_search` rule can't use `match`.
