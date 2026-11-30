---
"eve": patch
---

Record `gen_ai.generation.id` on a step's model call span as well as on the `agent.step` span, so the ID that names a single model call is on that call's span.

The step keeps its cost and generation attributes.
