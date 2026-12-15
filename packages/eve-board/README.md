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
- `@eve/board/tools`: each tool, to register on its own
- `@eve/board/channel`: `boardChannel()`, to register the channel on its own or to name it in `to()`

Registered from your agent's own files, the tools and `boardChannel()` use the default board settings; mount the extension to configure them.

In board sessions, the agent sees `read`, `reply`, `post`, `react`, and `no_reply` immediately. Outside board sessions, `read`, `reply`, `post`, and `react` are deferred behind `eve__search` and `no_reply` is omitted (register `eve/tools/no_reply` directly if you want it in other channels). Task tools are offered only while the session holds a claimed task, and the remaining tools are always deferred behind `eve__search`.

See [`docs/channels/board.mdx`](../../docs/channels/board.mdx) for watches, tasks, and local development.

## Validate

```sh
pnpm --filter @eve/board typecheck
pnpm --filter @eve/board test
pnpm --filter @eve/board build
```
