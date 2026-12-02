---
"eve": patch
---

Client projections and session folds now discard content parts and replies from model runs settled as `abandoned`, so retried model attempts do not leave duplicate reasoning or stale text in messages or transcripts.

Thanks @xiaok for reporting this in #5896.
