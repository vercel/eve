---
"eve": patch
---

Stamp each streamed progress line, such as `content.delta`, with the time it was written, so readers and `eve logs` see when the model's first token arrived and not the time of the previous commit. Lines written by older versions keep the previous commit's time.
