---
"eve": minor
---

Add `--session <id>` to `eve remote connect`, return `404` for unknown in-process session streams, remove the no-op `--resume` flag from `eve dev`, and restore `eve dev` default port resolution (`$PORT`, then `2000`).

Since `eve dev` runs sessions in memory, use `eve build` and `eve start` (with `eve remote connect --url <url> --session <id>`) for local durable session recovery. Thanks @ruizemanuel for reporting #7282 and #7293.
