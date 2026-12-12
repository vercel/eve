---
"eve": patch
---

Reduce per-turn runtime overhead by advancing session delivery stream cursors, caching lowered tool model schemas and envelope measurements, using Node native UTF-8/base64/SHA-256 fast paths when available, and avoiding redundant projection, dynamic-slot, and Immer proxy work across turns and tool steps.
