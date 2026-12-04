# @eve/ahp

`@eve/ahp` exposes an eve agent as an [Agent Host Protocol](https://microsoft.github.io/agent-host-protocol/) (AHP 1.1.0) host over eve's native `WS()` channel routes. AHP clients connect over WebSocket, list and create sessions, stream turns, answer approvals and prompts, and reconnect to the same durable eve sessions that other eve channels use.

## Install

```sh
pnpm add @eve/ahp
```

```ts
// agent/extensions/ahp.ts
import ahp from "@eve/ahp";
import { localDev } from "eve/channels/auth";

export default ahp({ name: "Support agent", route: "/eve/v1/ahp", auth: localDev() });
```

`auth` is required: use `localDev()` for `eve dev` and your production authenticator elsewhere, or `none()` for explicit public access. Each authenticated principal sees only the sessions it created or that another channel addressed to it.

The channel serves AHP at `/eve/v1/ahp` by default in both `eve dev` and Vercel Functions WebSockets.

## Entry points

- `@eve/ahp`: the extension, which registers the AHP channel.
- `@eve/ahp/channel`: `ahpChannel()`, to register the channel on its own or to name it in `to()`.

## What maps to what

- `ahp-root://` lists sessions and streams `root/sessionAdded`, `root/sessionRemoved`, and `root/sessionSummaryChanged`.
- `ahp-session:/<id>` and `ahp-chat:/<id>` read eve's `SessionView` and stream response parts, deltas, reasoning, turn completion, queued messages, background work, and subagent worker chats.
- eve approvals become AHP `pending-confirmation` tool calls and `chat/toolCallConfirmed`.
- eve interaction prompts become `chat/inputRequested` and `chat/inputCompleted`.
- eve connector sign-ins become `auth/required`; `authenticate` delegates to `onAuthenticate` when configured, because eve settles connector sign-in through its OAuth flow.

Sessions resolve through eve channel addresses, so an AHP client sees the same durable session as Slack, HTTP, `@eve/board`, or another channel that targets the AHP channel.

## Multi-player sessions

By default every authenticated principal gets its own namespace, so sessions stay strictly isolated. Configure `sessionNamespace` to share sessions among principals whose verified auth maps to the same value, such as a workspace or room ID:

```ts
export default ahp({
  auth: localDev(),
  sessionNamespace: (auth) => String(auth.attributes.workspace ?? ""),
  principalProfile: (auth) => ({ handle: `@${auth.principalId}` }),
});
```

Every connection keeps its own verified principal. `initialize` advertises it under `_meta["x-multiplayer"].self`, user messages carry `_meta["x-author"]`, and approvals, input answers, and cancellations carry `_meta["x-actor"]`. Pending interactions list `_meta["x-allowedPrincipals"]` and reject answers from other principals.

Personal sign-in prompts are sent only to the targeted principal. Per-principal drafts, read/archived flags, and read watermarks live on `x-user-state:/<sessionId>`, and ephemeral presence streams over `x-session/presenceChanged` without touching the durable session log or `serverSeq`.

## Validate

```sh
pnpm --filter @eve/ahp typecheck
pnpm --filter @eve/ahp test
pnpm --filter @eve/ahp build
```
