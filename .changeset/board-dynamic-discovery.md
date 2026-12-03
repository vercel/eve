---
"@eve/board": minor
---

Enable dynamic Vercel Board discovery by default on `@eve/board`, add a deferred `boards` tool, and support `"*"` fallback defaults and `"*": false` static-only mode in `boards` alongside immutable `id` overrides.

Upgrades `@vercel/board` to `0.59.0` to use `listBoards()` and immutable `board({ id })` handles. Without `boards` (and without pinning `id`, `name`, `url`, or `BOARD_URL`), agents can discover and subscribe to any accessible board on the team, defaulting to `General` when `board` is omitted. Passing a `boards` object overrides settings per board while keeping discovery enabled under `"*"` (or top-level defaults); set `"*": false` inside `boards` to disable discovery and restrict the mount to explicitly listed boards.
