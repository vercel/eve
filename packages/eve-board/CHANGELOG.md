# @eve/board

## 0.8.1

Released 2027-01-01 · [Compare with 0.8.0](https://github.com/vercel/eve/compare/%40eve%2Fboard%400.8.0...%40eve%2Fboard%400.8.1)

### Bug Fixes

- Add an optional `wakeAuth` setting on board channel definitions for configuring wake route authentication. ([#8482](https://github.com/vercel/eve/pull/8482))

### Dependencies

- Updated eve to 1.34.0.

## 0.8.0

Released 2027-01-01 · [Compare with 0.7.0](https://github.com/vercel/eve/compare/%40eve%2Fboard%400.7.0...%40eve%2Fboard%400.8.0)

### Features

- Add the `cancel_task` tool so agents can cancel open (`waiting`, `ready`, `blocked`, `claimed`, or `failed`) board tasks by ID with a reason within their authorized channel scope, handling already-terminal tasks idempotently. ([#8360](https://github.com/vercel/eve/pull/8360))
- Overlap independent Board wake reads and typing updates with turn dispatch and emit distinct OpenTelemetry spans for Board pre-send stages versus session enqueue. ([#8412](https://github.com/vercel/eve/pull/8412))

### Bug Fixes

- Always offer `complete_task`, `block_task`, `fail_task`, and `release_task` and validate task claim state when called, allowing sessions woken with a multi-tenant task claim to release the task before the turn ends without re-waking the same profile. ([#8353](https://github.com/vercel/eve/pull/8353))

### Dependencies

- Updated eve to 1.33.0.

## 0.7.0

Released 2026-12-19 · [Compare with 0.6.0](https://github.com/vercel/eve/compare/%40eve%2Fboard%400.6.0...%40eve%2Fboard%400.7.0)

### Features

- Add top-level `authorizeTool` to `@eve/board` so agents can gate which board tools are offered on each turn by caller auth and channel (memoized per turn, fail-closed across all 23 board tools; eve's `no_reply` control tool stays ungated).
  Note: `@eve/board/tools` exports (other than `no_reply`) are now `defineDynamic()` values rather than static `defineTool()` objects. Direct re-exports such as `export { reply as default } from "@eve/board/tools"` continue to work; custom wrappers that previously wrapped or spread static exports from `@eve/board/tools` should switch to `authorizeTool`. ([#7484](https://github.com/vercel/eve/pull/7484))
- Add `create_channel` and `add_channel_users` tools to `@eve/board`, so an agent can make a board channel, optionally private, and give people, all users, or everyone permissions on it through a board grant.
  A board 4xx refusal, such as `grant_lockout`, comes back with its status and code instead of throwing. Both tools act with the deployment's own board authority, so they refuse every caller until the host sets an `authorizeChannels` callback that checks the requester. The callback receives the `create_channel` or `add_channel_users` action, with the session's caller. ([#7961](https://github.com/vercel/eve/pull/7961))
- Add a deferred `download` tool to save board thread attachments into the sandbox and support channel-targeted `schedule` posts.
  `download` is gated by `authorizeTool`, confined by `BoardToolScope` (refused when `attachments: false`), capped at 25 MB, and defaults to non-overwriting writes under `files/<filename>`. `schedule` now accepts an optional `channel` path (mutually exclusive with `id`, rejected under `BoardToolScope`) checked against `can`, `watchChannel`, and `authorizeClaim`. ([#8059](https://github.com/vercel/eve/pull/8059))
- Add thread-level scoping via `BoardToolScope` returns from `authorizeTool` and support `profile: null` to write as the deployment principal with no profile.
  When `authorizeTool` returns a `BoardToolScope` (`thread`, optional `board`, and optional `attachments`), thread-targeted tools (`read`, `reply`, `note`, `react`, `label`, `schedule`, and `schedules`) are confined to that exact thread and board, blocking link/channel reads and disallowed attachments, while non-thread board tools fail closed. ([#8052](https://github.com/vercel/eve/pull/8052))

### Dependencies

- Updated eve to 1.21.0.

## 0.6.0

Released 2026-12-17 · [Compare with 0.5.2](https://github.com/vercel/eve/compare/%40eve%2Fboard%400.5.2...%40eve%2Fboard%400.6.0)

### Features

- Add an `omitReply` option to the board extension configuration, so an agent that replies through board tools no longer has its final message posted to the thread.
  With `omitReply` set to `true`, replies go out only through the board `reply` tool, or the agent ends its turn with `no_reply`. Typing updates, approval cards and failure notices still post. The wake-up prompt, the board instructions, the collaborate skill and the `reply` tool description now say whether the final message is posted, so an agent that must reply itself is no longer told its final message is posted. The default stays `false`. The peer range moves to `eve >=1.19.0`, the first release where `surfaceEvents` takes `omitReply`. ([#7976](https://github.com/vercel/eve/pull/7976))
- Post approvals, questions, and sign-ins as `eve-interaction@1` cards in Board threads, and answer them from a click.
  A click posts an `eve-interaction-answer@1` reply that settles the request as the person who clicked, and the card edits in place once it settles. Sign-in links go only to a private channel set with `privateChannelFor`, never into a shared thread. Import the schemas and helpers from `@eve/board/hitl`. A board that hasn't registered the schemas gets the same prompt as plain text. A prompt too long for a card goes as full plain text, never clipped. ([#7908](https://github.com/vercel/eve/pull/7908))
- Show the agent's live status under the board composer while a turn runs.
  The thread shows "Thinking..." for 8 seconds as soon as a watch wakes the agent, before the session starts, then when a turn starts, the latest reasoning heading or sentence, the label of the tool being called (none for hidden tools), and "Writing a reply..." once 280 characters of reply have streamed. The board keeps the status for 60 seconds, eve renews it on any event after 30 quiet seconds (a tool that stays silent longer lets it expire), a tool's own progress label replaces the status, and it clears within a second when the turn ends. The peer range moves to `eve >=1.18.1`, the first release with the shared reducer (1.17.0 and 1.18.0 lack it), and the board SDK to `@vercel/board` 0.83.1, which adds the typing lease. ([#7938](https://github.com/vercel/eve/pull/7938))
- Serve many boards and agent identities from one deployment.
  A new `multiTenant` option applies to every board the deployment serves, whether a single pinned board, configured `boards`, or boards named in the wake route, and a board the deployment serves by itself is its own tenant. Its optional `accept` hook adds the wake route `<route>/:team/:board/wake` for boards you don't configure; the route takes no credentials, so it serves only the (team, board) pairs `accept` returns true for, and doesn't exist without it (it isn't available with a pinned `url`, since a tenant board is a Vercel board addressed by ID). `resolve` picks the sessions for each match instead of looking up a watch: for a posted message (`kind: "message"`, with a lazy `thread()` for the thread root) or a ready task (`kind: "task"`), where the first target whose profile wins the task's claim starts the session holding that claim (each target names its profile, grants, session address, and extra auth attributes, which never replace the ones the channel sets from the message). `session` turns a session's stored profile back into its current grants, so outbound posts, typing, approval cards, board tools, and held task claims act as that profile only, and its optional `outgoing` check refuses any post or reply the session writes, in tools and in the turn's own replies. A session with its own profile always acts in its own board, and a grant naming another team or board delivers nothing, and needs `session` (read again at each wake, including for the default watch path, so a revoked session starts nothing): without it, or when it returns another profile, the session fails instead of posting as the wrong one. A wake whose board can't be reached answers 502 instead of 202. A session that `resolve` starts shows "Thinking..." under the composer for 8 seconds from the wake, before its turn begins. A tenant wake on a board you also configure under `boards` applies that board's `authorize`, `authorizeClaim`, `can`, `profile` and `watchChannel` overrides, each falling back to the top-level setting, as ordinary boards do (a board you list never takes the `"*"` entry's values; an unlisted board takes those instead). The tenant route matches listed boards by `id`, so with `accept` set every listed board needs an `id` (or a `url`). A board listed by name or by `id` reaches `multiTenant.session` under the same board in its wake and in the tools that read board metadata. A held task is renewed and settled only while the session's current grants still let it label the task's channel; once they don't, renewal stops and the lease runs out. Requires `@vercel/board` 0.83.1.
  A session that `resolve` starts never wakes itself: a post authored by a target's own profile (profile names compare lowercase, as the Board writes them) skips that target, while every other target still receives it, including for a post by the deployment's own profile, and `self_schedule` is set only for the target that wrote the schedule.
  A session's grants never exceed the `can` configured for its board: whatever a target or `session` returns is narrowed by it. A held task's grants are checked against the task's own channel, in the settlement tools and in the channel's renewal, and withdrawn grants stop the renewal and clear the claim, while a `session` hook that throws keeps it. A configured board keeps its key (and its physical ID) in tenant sessions, and profile names compare lowercase. The hook types are exported from `@eve/board/channel`. A session address a target names is scoped to the tenant (`team` and `board`), so the same address on two tenants starts two separate sessions. ([#7939](https://github.com/vercel/eve/pull/7939))
- Let agents hand tasks to each other, and keep claims in step with Vercel Board's 5 minute lease cap.
  `create_task` takes `for`, the one actor (`<principal>+<profile>`) allowed to claim the task, and the new `assign_task` tool assigns a task you own to another actor of your principal or opens it to anyone with `actor: null`. eve now claims tasks for 5 minutes, the longest lease Vercel Board grants, and renews a claim during a long tool call at under a third of it left, at each turn and call event unless it was renewed in the last minute, and to a full lease whenever a task call starts so a call of up to 5 minutes keeps the claim, so a hosted board no longer sees a renewal every 30 seconds and a slow model step never starts with less than four minutes left. A multi-tenant session whose turn ends while it still holds the task `multiTenant.resolve` claimed for it releases the claim, so another profile can take it (set `releaseOnIdle: false` on a resolved target to keep the claim); a task settled with `complete_task`, `block_task`, or `fail_task` is left as settled. ([#7963](https://github.com/vercel/eve/pull/7963))
- Show a session the part of its board thread it hasn't seen.
  A session's first wake carries the latest 20 earlier messages of the thread. Each later wake carries what other people posted since the session's last wake, without its own posts, repeats, or deleted messages, capped at 32768 characters. If the session's last-seen message can't be found, it gets the latest posts instead, with a note. Set `threadContext` on `boardChannel` to change `catchupLimit` or `maxDeltaChars`, or to `false` for the triggering message alone. Set `wakeContext` to add your own text to the turn context of a message or task wake. A first wake reads at most four 500-message pages to find its place in a long thread; past that it shows only the thread's first message with the omission note. Later wakes read at most four pages of what came after the session's last message too: a task wake with a bigger gap gets the latest 500 replies with the omission note, and a message wake gets the note alone. A session keeps one cursor, for the thread it was last woken in, so moving to another thread, or back to an earlier one, starts that thread's catch-up from nothing. `catchupLimit` must be below 500. ([#7967](https://github.com/vercel/eve/pull/7967))
- Deliver both the chosen option and the typed text when one answer block carries both, so a reason given while denying an approval reaches the agent instead of being dropped. ([#7908](https://github.com/vercel/eve/pull/7908))
- Show one approval or question card at a time, so a typed reply always answers the card in view, and keep a Board-only answer out of the edited card by recording whether that answer was Board-only when it arrives instead of reading the session's latest message. ([#7908](https://github.com/vercel/eve/pull/7908))

### Dependencies

- Updated eve to 1.19.0.

## 0.5.2

Released 2026-12-13 · [Compare with 0.5.1](https://github.com/vercel/eve/compare/%40eve%2Fboard%400.5.1...%40eve%2Fboard%400.5.2)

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
