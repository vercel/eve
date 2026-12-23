---
"eve": patch
---

Preserve background task promotion and steering detachment when overriding or wrapping the built-in `bash` tool with `defineTool({ ...bash, ... })`, and restore calling `bash.execute(input, ctx)` directly.

Thanks @Syed-Ahmed02 for reporting this in #7840.
