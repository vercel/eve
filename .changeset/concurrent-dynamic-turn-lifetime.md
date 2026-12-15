---
"eve": minor
---

Evaluate dynamic tools, connections, subagents, skills, instructions, and memory recalls concurrently in definition order, add `defineDynamic(fn, { lifetime: "turn" })` to reuse resolved values across steps of the same turn, and avoid rebuilding live dynamic definitions during `defaultEveHarness` `next`-stage checks on resumed turns.
