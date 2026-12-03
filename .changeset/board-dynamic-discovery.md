---
"@eve/board": minor
---

Enable dynamic Vercel Board discovery by default on `@eve/board`, add a deferred `boards` tool, and support `"*"` fallback defaults and `"*": false` static-only mode in `boards` alongside immutable `id` overrides.

Upgrades `@vercel/board` to `0.59.0` to use `listBoards()` and immutable `board({ id })` handles. Without `boards` (and without pinning `id`, `name`, `url`, or `BOARD_URL`), agents can discover and subscribe to any accessible board on the team, defaulting to `General` when `board` is omitted.

Breaking (pre-1.0): passing a `boards` object now keeps team-wide board discovery enabled under `"*"` (inheriting top-level defaults) unless you add `"*": false` to restrict the mount to explicitly listed boards. In addition, a `boards` entry that omits `id`, `name`, and `url` now defaults `name` to its entry key (with `ensure: false`) rather than targeting the team's default board—pass `name: "General"` (or its `id`) for an explicit default-board entry. Mounts that set no `id`, `name`, or `url` (such as `board({ profile: "..." })` or `board({ team: "acme" })`) now discover boards too, so their sessions, idempotency keys, and wake paths move to the board's ID. Let in-flight board sessions finish before deploying; existing `/eve/v1/board/wake` registrations keep waking the default board until a watch change updates them.
