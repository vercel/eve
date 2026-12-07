---
"eve": patch
---

Skip the redundant `realpath` command in `write_file` on Vercel sandboxes by resolving the canonical path in the existing pre-write probe and uploading directly via an internal canonical-path write fast path.
