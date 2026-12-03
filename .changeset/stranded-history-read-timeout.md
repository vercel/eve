---
"eve": patch
---

Continue retiring a stranded session when reading its history times out, skipping the best-effort `session.ended` event instead of aborting retirement and leaving the channel stuck.

Thanks @raffaeletrevisan-ovc for reporting this in #6588.
