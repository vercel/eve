---
"@eve/board": minor
---

Add a deferred `download` tool to save board thread attachments into the sandbox and support channel-targeted `schedule` posts.

`download` is gated by `authorizeTool`, confined by `BoardToolScope` (refused when `attachments: false`), capped at 25 MB, and defaults to non-overwriting writes under `files/<filename>`. `schedule` now accepts an optional `channel` path (mutually exclusive with `id`, rejected under `BoardToolScope`) checked against `can`, `watchChannel`, and `authorizeClaim`.
