---
"eve": patch
---

`read_file` now stops reading files larger than 20 MiB and returns an error that points to reading part of the file in the sandbox, instead of loading the whole file into memory.
