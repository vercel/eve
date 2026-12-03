---
"eve": patch
---

Fix deployed turns failing when `eve/extensions/self-modification/remote` is mounted, because its `modify` subagent set an `approval` that dynamic subagents cannot select.

The subagent's `bash`, `read_file`, `write_file`, `edit_file`, `glob`, and `grep` tools now use `steered()` like `publish` and `registry_add`, so they ask the caller before running while other people's messages steer the turn. Thanks @nicklausroach for reporting this and proposing the fix in #7215.
