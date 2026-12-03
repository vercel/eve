---
"eve": patch
---

On an OpenAI Responses model, a text summary (`textCompaction()`, `compaction.model`, or the text fallback when OpenAI's own compaction fails) is now appended after the messages it keeps, so OpenAI keeps their reasoning.

Native OpenAI compaction is still the default there. The kept messages stay unedited, so eve no longer caps kept tool results or rewrites kept assistant messages as text on that model. A compaction strategy's checkpoint can now sit anywhere in the history, and eve checks only that there is at most one.
