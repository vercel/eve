---
"eve": patch
---

Deduplicate tail and stream-version lookups on bounded session stream reads and start pulling the historical stream in parallel with the tail lookup so snapshot reads overlap stream transfer and key resolution.
