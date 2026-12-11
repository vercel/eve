---
"eve": minor
---

Add `experimental.eagerToolExecution` on `defineAgent()` to opt into starting auto-approved inline tool calls eagerly as each `tool-call` arrives in the model stream instead of waiting for stream completion.

Off by default. When enabled, tools that require human approval, are denied by policy, declare `endsTurn`, or run as workflow tools continue waiting for stream completion, while inline tools that can promote to background tasks (such as `bash`) also run eagerly and hand off after stream completion. Because execution begins before the provider's finish reason arrives, auto-approved inline tools emitted before a response ends early (`length`, `content-filter`, or a mid-stream failure) may already have run; on a mid-stream failure after eager work started, eve settles in-flight calls (cancelling any promoted tasks) and appends an interrupted-attempt note listing the executed calls and their status (without raw tool outputs) to session history so retries do not repeat completed side effects.
