---
"eve": patch
---

`read_file` and `edit_file` now stop reading files larger than 20 MiB and return an error that points to working on the file in the sandbox, instead of loading the whole file into memory.

Attachment re-reads stop at the recorded size, the host sandbox streams file reads, the just-bash sandbox rejects files over 20 MiB before reading them, and cancelling a Docker sandbox read stops `cat` inside the container.
