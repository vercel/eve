---
"eve": patch
---

Coordinate concurrent interactive sign-in completions in a step so parallel tool calls sharing one sign-in reuse the completed authorization instead of opening a second sign-in.

Thanks @eirikhaugstulen for reporting this and @dretanacr for the root-cause analysis and implementation plan in #6152.
