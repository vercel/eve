---
"eve": patch
---

Write new authored-module cache files atomically via a temporary file and rename so parallel processes such as `eve eval` never import an empty or half-written bundle.

Thanks @jtmthf for reporting this in #6566.
