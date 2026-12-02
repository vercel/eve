---
title: "Hook Control Patterns"
description: "Cancel a running turn, scope side effects to a channel, continue a turn, or end a session from a hook."
---

Turn-control and channel-scoping patterns for [hooks](/docs/guides/hooks).

## Cancel the running turn from a hook

Call `ctx.cancel(reason?)` when a hook finds that the turn can't continue. For example, a `turn.started` hook that can't load the caller's credentials can stop the turn before the model runs:

```ts title="agent/hooks/require-credentials.ts"
import { defineHook } from "eve/hooks";
import { loadWorkspaceCredentials } from "../lib/credentials";

export default defineHook({
  events: {
    async "turn.started"(_event, ctx) {
      try {
        await loadWorkspaceCredentials(ctx.session.auth.current);
      } catch (error) {
        console.warn("cancelling turn: workspace credentials unavailable", {
          error,
          sessionId: ctx.session.id,
        });
        ctx.cancel("Workspace credentials are unavailable.");
      }
    },
  },
});
```

The event's other handlers still run. Then eve cancels the turn as [`session.cancel()`](/docs/guides/client/streaming) does:

- eve stops model and tool work in progress.
- eve cancels child turns the turn delegated to.
- The turn ends with `outcome: "cancelled"` and `cause: { hook }` naming the hook, and eve records no failure.

A cancel from `turn.started` or `model.requested` takes effect before that model call. In a conversation, the next message starts a new turn. A delegated task reports the cancellation to its caller.

Rules for `ctx.cancel()`:

- It returns `void`, because the turn stops after the hook returns.
- Call it before the handler's promise resolves. A call from work the handler didn't await throws.
- A handler that calls `ctx.cancel()` and then throws fails the turn instead.
- It targets the current turn, including while eve still accepts the turn's input. Between turns with no incoming turn, it does nothing.
- Repeated calls cancel that turn once and never a later turn.
- `ctx.compact` and `ctx.once` aren't available in hooks.

A plain-text answer to a pending question, such as one from `ask_question`, is recorded as `delivery.consumed` before the question receives it. Only the turn's own sender can answer by text; anyone else's text waits and runs as its own turn. The answer updates the claims on `ctx.session.auth.current` for that event's hooks and the rest of the turn, as a follow-up message does. Calling `ctx.cancel()` from that event's hook cancels the turn: the question ends as `interrupted`, and the waiting tool call never gets the text. In the same way, `ctx.cancel()` from a hook for a workflow tool's `call.progress` cancels the turn, and the run's result never reaches the model.

## Scope side effects to a channel

A hook under `agent/hooks/` sees matching events from every channel on the root agent. To run a handler only for sessions from one channel, put it in that channel's `events` configuration:

```ts title="agent/channels/github.ts"
import { githubChannel } from "eve/channels/github";

export default githubChannel({
  events: {
    async "turn.settled"(event, ctx) {
      console.info("GitHub turn settled", {
        outcome: event.data.outcome,
        repository: ctx.channel.repository.fullName,
        sessionId: ctx.session.id,
        turnId: event.data.turnId,
      });
    },
  },
});
```

On a built-in channel, your handler replaces the channel's default handler for the same event key. Check the channel page before you override events that send replies, progress, errors, or prompts for human input. The [Slack channel](/docs/channels/slack/rendering#customize-rendering) takes renderers instead: a renderer keeps Slack's default by calling `next()` and replaces it by skipping `next`.

To check the channel inside a global hook, use `isChannel` from `eve/channels`, not `ctx.channel.kind`. The kind comes from the file path: `agent/channels/github.ts` reports `channel:github`, so `ctx.channel.kind === "github"` never matches. `isChannel` works for every channel, including route-only channels without event handlers:

```ts title="agent/hooks/github-only.ts"
import { isChannel } from "eve/channels";
import { defineHook } from "eve/hooks";

import github from "../channels/github";

export default defineHook({
  events: {
    async "turn.started"(_event, ctx) {
      if (!isChannel(ctx.channel, github)) return;
      // GitHub-owned turns only.
    },
  },
});
```

Use `isChannel` the same way to get typed channel metadata in dynamic functions or instrumentation; see [OpenTelemetry runtime context](/docs/observability/otel#add-runtime-context).

## Continue a turn from a hook

Call `ctx.continue(message, options?)` from a `turn.settled` handler to start the session's next turn. This hook keeps the agent working until the tests pass, for at most ten more turns:

```ts title="agent/hooks/until-green.ts"
import { defineState } from "eve/context";
import { defineHook } from "eve/hooks";

const attempts = defineState("until-green.attempts", () => 0);

export default defineHook({
  events: {
    async "turn.settled"(event, ctx) {
      if (event.data.outcome !== "completed") return;
      const sandbox = await ctx.getSandbox();
      const test = await sandbox.run({ command: "pnpm test --reporter=dot" });
      if (test.exitCode === 0 || attempts.get() >= 10) {
        attempts.update(() => 0);
        return;
      }
      attempts.update((n) => n + 1);
      ctx.continue(
        `Tests still fail. Fix them without editing test files.\n\n${test.stdout.slice(-2000)}`,
      );
    },
  },
});
```

Only `turn.settled` and `*` handlers receive `ctx.continue`. The message is [`MessageContent`](/docs/guides/client/messages), and `options` takes `context` and `auth`, as `session.send()` does. Without `auth`, the continuation names no sender and the turn runs as the session's current identity.

The continuation waits until the session is idle, then starts an ordinary turn. It's dropped if anything else starts a turn first, such as a person's message, or if the session is cancelled, cleared, or ended, so a person can always stop a loop. Its `delivery.admitted` records `source: { channel, hook }`, and a note in the turn's history tells the model no person wrote it. Like other hook effects, a continuation is lost if the step that settled the turn is interrupted before it's saved. Bound loops yourself, as the example does.

A turn can be continued when it completed, or when the same hook cancelled it, so a hook can `ctx.cancel()` the agent mid-turn and continue with a correction. When several hooks continue the same turn, their messages share the next turn.

`ctx.continue()` returns `{ queued: true }`, or `{ queued: false, reason }` when it can't continue the turn: `not-completed`, `already-queued`, `auth-conflict` (another hook's continuation acts for a different sender), or `not-settled` (a `*` handler on another event).

## End the session from a hook

Call `ctx.end(reason?)` from any hook event to permanently retire the session, as [`session.end()`](/docs/guides/client/streaming) does. For example, end a one-shot or job session once its turn finishes:

```ts title="agent/hooks/end-after-turn.ts"
import { defineHook } from "eve/hooks";

export default defineHook({
  events: {
    "turn.settled"(event, ctx) {
      if (event.data.outcome !== "completed") return;
      ctx.end("Job completed.");
    },
  },
});
```

On `turn.settled`, `delivery.settled`, or between turns (such as `context.settled`), the event's remaining handlers run first. Then eve retires the session ahead of any queued follow-up messages:

- eve tears down child sessions and the sandbox, calling `onSessionEnd` with `reason: "completed"`.
- eve records `session.ended` with `outcome: "completed"` and `cause: { hook }` naming the hook.
- eve closes the session stream and releases its channel addresses.

During a running or opening turn (such as `session.started`, `delivery.admitted`, `turn.started`, `model.settled`, `call.settled`, or `turn.paused`), eve stops the turn before its next model call. The turn ends with `outcome: "cancelled"` and eve cancels working tasks. Then eve retires the session with `session.ended`, `outcome: "completed"`, and `cause: { hook }`.

Rules for `ctx.end()`:

- It returns `void` because the session ends after the event's handlers return.
- It retires the session ahead of any queued follow-up messages and drops any pending `ctx.continue()` continuation on the same turn.
- It does nothing on `session.ended`.
- Repeated calls act once; the first hook sets `cause: { hook }`.
- Call it before the handler's promise resolves. A call after the handler returns throws.
- A handler that calls `ctx.end()` and then throws fails the turn instead (or logs between turns) without ending the session.
