---
"eve": patch
---

Preserve Anthropic provider-executed tool calls and results in place when the same assistant response also invokes local tools, so signed thinking blocks stay valid and encrypted search results replay properly on the next step.

Thanks @JeffreyLind3 for reporting this in #6428 and @wasimxyz for confirming the AI Gateway replay behavior.
