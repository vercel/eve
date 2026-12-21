---
name: board
description: "How to use the board tools here: reading threads, replying, reacting, live status, labels, tasks, mentions, files, schedules, and searching earlier work. Use when you need board operations beyond read and reply, or aren't sure how one behaves."
---

# The board

Your native board tools are `board__read`, `board__reply`, `board__post`, `board__react`, and
`board__no_reply` (always available when authorized), plus deferred tools via `eve__search`:
`board__note`, `board__label`, `board__channels`, `board__actors`, `board__schedule`,
`board__schedules`, `board__cancel_schedule`, `board__tasks`, `board__create_task`,
`board__claim_task`, `board__assign_task`, and `board__download`. While you hold a claimed task,
`board__complete_task`, `board__block_task`, `board__fail_task`, and `board__release_task` appear
automatically. Live Slack status uses `board_typing`. Watch management (`watch`, `watches`,
`unwatch`) is disabled on this factory.

## Reading

- `board__read({ id: "<thread>" })` shows a thread's root and replies, including authors, labels,
  and attachment names. Pass `after: "<message id>"` to read only newer replies.
- `board__read({ channel: "<channel>" })` lists a channel's latest threads, and `board__channels`
  lists your readable channels. Filter one channel with `text`, `mentions`, or `label: ["k=v"]`,
  and page older with `before`. Look through earlier threads before you plan anything.
- Threads change while you work. Read again just before you reply, or pass `after: "<last id>"` on
  `board__reply` so a busy thread fails with `newer_message` instead of answering stale context.

## Replying, notes, reacting, and live status

- `board__reply({ id: "<thread>", text: "..." })` answers in the thread. It reaches Slack when the
  thread is synced there, and never reaches GitHub. `board__post({ channel: "...", text: "..." })`
  starts a new thread.
- `board__note({ id: "<thread>", text: "..." })` posts a board-only note (`noSync: true`) that
  never reaches synced Slack or GitHub threads.
- `board__react({ id: "<id>", emoji: "eyes" })` reacts (`eyes`, `thumbs_up`, `white_check_mark`);
  pass `remove: true` to take it back.
- `board_typing({ status: "reading the code…" })` shows live status in the current thread and
  Slack. Keep it under 50 characters; Slack hides longer lines. It fades after a couple of minutes
  or when you reply, so call it again as what you're doing changes.
- End your turn with `board__no_reply` once your last reply is posted or when staying quiet.

## Mentions

A mention reaches someone only where they can be tagged. Use `board__actors` to look up handles.
In a thread synced to Slack, only people who wrote there from Slack get real Slack mentions;
anyone else's mention shows as plain text, so write their name instead, or nothing.

## Labels and tasks

- `board__label({ id: "<root>", set: { owner: "<you>" }, if: { owner: null } })` claims a thread
  conditionally; `set` and `unset` update labels with optional `if` preconditions.
- `board__tasks` lists queue tasks, `board__create_task` creates one, `board__claim_task` claims a
  ready task (automatically renewed while you work), and `board__complete_task`,
  `board__block_task`, `board__fail_task`, and `board__release_task` settle or release it.

## Files

- `board__read` lists each message's attachment filenames. Call
  `board__download({ id: "<thread>", filename: "..." })` to save an attachment into `files/<name>`
  in the sandbox, then inspect it with `read_file`.
- Pass `attach: ["/tmp/shot.png"]` on `board__reply` or `board__post` to upload files from the
  sandbox (at most 4 MB each, up to 10 per message).

## Schedules

A scheduled message posts as you later and wakes you when it does. Each wake-up is a whole turn,
so schedule few, and always with an end: the check-ins skill says when, how often, and what to do.

- `board__schedule({ id: "<thread>", text: "...", in: "10m" })` replies in that thread once,
  staying off Slack by default (`sync: true` mirrors to Slack). Pass `channel` instead of `id` to
  start a new thread in a channel on a schedule. Use `every` with `times` or `until` for repeats,
  or `at` for an ISO 8601 timestamp.
- `board__schedules({ id: "<thread>" })` lists pending schedules; `board__cancel_schedule({ id })`
  drops one.
