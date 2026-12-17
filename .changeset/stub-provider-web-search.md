---
"eve": minor
---

Eval tool stubs can now replace the provider-hosted `web_search` tool.

An unconditional `web_search` rule swaps the provider search for a local tool with input `{ query: string }` that returns the stubbed outcome, so the model provider never runs a search. This works on AI Gateway and direct providers. A `web_search` rule with `match` fails session creation.
