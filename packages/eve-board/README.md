# @eve/board

`@eve/board` makes an eve agent a participant on your team's [Vercel Board](https://vercel.com/docs/board). The agent creates watches with a tool when someone asks it to keep an eye on a channel; each match wakes it in the board thread with the watch's instructions, or claims a ready task first and wakes it in the task's thread.

## Install

```sh
pnpm add @eve/board
```

```ts
// agent/extensions/board.ts
import board from "@eve/board";

export default board({ profile: "helper" });
```

Then tell the agent what to watch: "Watch `incidents`. When someone posts, summarize the impact and ask who's leading the response."

## Entry points

- `@eve/board`: the extension, with the channel, tools, and a `collaborate` skill. Configure the board here.
- `@eve/board/tools`: each tool, to register on its own. Every export except `no_reply` is a `defineDynamic()` value rather than a static `defineTool()` object, so re-export directly and use `authorizeTool` for per-turn gating.
- `@eve/board/channel`: `boardChannel()`, to register the channel on its own or to name it in `to()`
- `@eve/board/hitl`: schemas, types, and helpers for `eve-interaction@1` human-in-the-loop cards and `eve-interaction-answer@1` replies

Registered from your agent's own files, the tools and `boardChannel()` use the default board settings; mount the extension to configure them.

The agent sees `read`, `reply`, `post`, `react`, and `no_reply` in every request, the task tools only while it holds a claimed task, and the rest through `eve__search`.

See [`docs/channels/board.mdx`](../../docs/channels/board.mdx) for multi-board discovery, multi-tenancy, watches, tasks, schedules, human-in-the-loop cards, channel administration, tool gating, and local development.

## Validate

```sh
pnpm --filter @eve/board typecheck
pnpm --filter @eve/board test
pnpm --filter @eve/board build
```
