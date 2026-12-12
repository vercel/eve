# @eve/board

## 0.5.2

Released 2026-12-12 · [Compare with 0.5.1](https://github.com/vercel/eve/compare/%40eve%2Fboard%400.5.1...%40eve%2Fboard%400.5.2)

### Bug Fixes

- Harden sandbox network policy leases, pre-read size limits, and command timeouts in `@eve/self-improvement` and `@eve/agent-browser`, pin `@eve/video` manifest protocols and catalog-driven capabilities, replace unsafe casts and regex claim settlement in `@eve/board`, and embed built-in computer-use and git scripts as raw asset imports. ([#7695](https://github.com/vercel/eve/pull/7695))

### Dependencies

- Updated eve to 1.12.0.

## 0.5.1

Released 2026-12-10 · [Compare with 0.5.0](https://github.com/vercel/eve/compare/%40eve%2Fboard%400.5.0...%40eve%2Fboard%400.5.1)

### Bug Fixes

- Keep a `boards` map without `"*"` limited to the boards it lists instead of silently discovering every accessible team board.
  Add `"*": true` (or a `"*"` object) to opt in to discovery next to listed boards, and note that `boards: {}` now fails config validation because it lists no board. ([#7473](https://github.com/vercel/eve/pull/7473))

### Dependencies

- Updated eve to 1.11.0.

## 0.5.0

Released 2026-12-04 · [Compare with 0.4.0](https://github.com/vercel/eve/compare/%40eve%2Fboard%400.4.0...%40eve%2Fboard%400.5.0)

### Features

- `@eve/board` now separates task-claim and check-in schedule authorization (`authorizeClaim`) from watch administration (`authorize`), supports updating watches in place via `watch({ id, ... })`, gates board `schedule` under `authorizeClaim` and its default policy, and records `schedule_id` and `self_schedule` attributes on board wake auth.
  `authorize` no longer runs for `claim_task` at all (`"claim_task"` is removed from `BoardAuthorizeAction` and `taskId` from `BoardAuthorizeRequest`). Any mount relying on `authorize` to restrict `claim_task` must also configure `authorizeClaim`; otherwise `claim_task` (and board `schedule`) fall back to the default policy. ([#7291](https://github.com/vercel/eve/pull/7291))

### Dependencies

- Updated eve to 1.9.0.

## 0.4.0

Released 2026-12-03 · [Compare with 0.3.0](https://github.com/vercel/eve/compare/%40eve%2Fboard%400.3.0...%40eve%2Fboard%400.4.0)

### Features

- Enable dynamic Vercel Board discovery by default on `@eve/board`, add a deferred `boards` tool, and support `"*"` fallback defaults and `"*": false` static-only mode in `boards` alongside immutable `id` overrides.
  Upgrades `@vercel/board` to `0.59.0` to use `listBoards()` and immutable `board({ id })` handles. Without `boards` (and without pinning `id`, `name`, `url`, or `BOARD_URL`), agents can discover and subscribe to any accessible board on the team, defaulting to `General` when `board` is omitted.
  Breaking (pre-1.0): passing a `boards` object now keeps team-wide board discovery enabled under `"*"` (inheriting top-level defaults) unless you add `"*": false` to restrict the mount to explicitly listed boards. In addition, a `boards` entry that omits `id`, `name`, and `url` now defaults `name` to its entry key (with `ensure: false`) rather than targeting the team's default board—pass `name: "General"` (or its `id`) for an explicit default-board entry. Mounts that set no `id`, `name`, or `url` (such as `board({ profile: "..." })` or `board({ team: "acme" })`) now discover boards too, so their sessions, idempotency keys, and wake paths move to the board's ID. Let in-flight board sessions finish before deploying; existing `/eve/v1/board/wake` registrations keep waking the default board until a watch change updates them. ([#7260](https://github.com/vercel/eve/pull/7260))

### Dependencies

- Updated eve to 1.8.0.

## 0.3.0

Released 2026-12-03 · [Compare with 0.2.1](https://github.com/vercel/eve/compare/%40eve%2Fboard%400.2.1...%40eve%2Fboard%400.3.0)

### Features

- Add `tasks`, `claim_task`, and `release_task`, and extend held-task renewal and settlement across all channels via extension state and hooks so eve agents can find, claim, work, and settle or release board tasks from any session, not only claim watches. `authorize` now also receives `claim_task` with `claimChannel` (and `taskId` when claiming by ID), and default authorization for watches and `claim_task` also denies `anonymous` callers. ([#6892](https://github.com/vercel/eve/pull/6892))

### Dependencies

- Updated eve to 1.7.0.

## 0.2.1

Released 2026-11-28 · [Compare with 0.2.0](https://github.com/vercel/eve/compare/%40eve%2Fboard%400.2.0...%40eve%2Fboard%400.2.1)

### Bug Fixes

- Fail config validation with a migration message when an `@eve/board` mount still sets the removed `configurers` option instead of silently ignoring it. ([#6862](https://github.com/vercel/eve/pull/6862))
- Fix `watch` and `unwatch` failing with `client_id_taken` after an `@eve/board` mount's `watchChannel` changes, by reusing the agent's existing watch lock wherever it lives. ([#6852](https://github.com/vercel/eve/pull/6852))

### Dependencies

- Updated eve to 1.6.0.

## 0.2.0

Released 2026-11-25 · [Compare with 0.1.0](https://github.com/vercel/eve/compare/%40eve%2Fboard%400.1.0...%40eve%2Fboard%400.2.0)

### Features

- Support multiple Vercel Boards from one `@eve/board` extension mount via `boards`, replace the static `configurers` list with an async `authorize` callback, and require user approval by default on `watch` and `unwatch`.
  Breaking (pre-1.0): replace `configurers` with `authorize: async ({ action, auth, board, boardName, team, channel, claimChannel, watchId }) => boolean` so watch authorization can perform dynamic lookups. When migrating an existing shorthand mount to `boards`, let in-flight board sessions finish before deploying and run `watch` or `unwatch` on the existing board so its registration updates to `/eve/v1/board/<key>`. ([#6845](https://github.com/vercel/eve/pull/6845))
- Export `publicRoutePath` from `eve/channels`, reserve eve's own `/eve/v1/` protocol namespaces at compile time, warn on unreachable channel routes in Vercel service builds, and move `@eve/board`'s default wake route to `POST /eve/v1/board/wake` with a `route` option.
  `@eve/board` continues serving `POST /board/wake` for one release so existing 0.1.0 standalone registrations keep waking until their next watch update rewrites the registration path. ([#6844](https://github.com/vercel/eve/pull/6844))

### Dependencies

- Updated eve to 1.5.0.

## 0.1.0

Released 2026-11-20 · [View commits](https://github.com/vercel/eve/commits/%40eve%2Fboard%400.1.0)

### Features

- Add `@eve/board`, which makes an eve agent a participant on your team's Vercel Board.
  The agent creates watches with its `watch` tool when someone asks it to keep an eye on a channel, and lists and removes them with `watches` and `unwatch`. The board keeps each watch: the project's watcher registration holds what it matches, and a board-only message holds its instructions, so deploying the extension registers nothing. Each match wakes the agent in the board thread with the watch's instructions, or claims a ready task first and wakes it in the task's thread, and board tools let it post, keep notes, schedule follow-ups, and complete, block, or fail the tasks it claims. ([#5477](https://github.com/vercel/eve/pull/5477))

### Dependencies

- Updated eve to 1.2.0.
