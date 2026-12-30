### `eve__search`, `eve__tool`, and `eve__skill`

The catalog tools let the model reach what isn't in its tool list. `eve__search` finds tools defined with `deferred: true`, agents defined with `tool: "deferred"`, every tool from the agent's [connections](/docs/connections), and deferred [skills](/docs/skills), and the events a session can subscribe to. `eve__tool` calls a deferred tool, agent, or connection tool by name, and `eve__skill` loads a skill, deferred or not. There is no add command; eve adds each one when the session has something it reaches, even when `defaultTools` is `false`:

- `eve__tool` comes with anything it can call: a deferred tool or agent, or a connection.
- `eve__skill` comes with any skill, so an agent whose only catalog entries are listed skills gets `eve__skill` alone.
- `eve__search` comes with anything it could find: whatever `eve__tool` can call, plus deferred skills and subscribable events.
- A session with none of these gets no catalog tools.

Declared entries count from the session's first step, and an entry a dynamic resolver returns counts from the step where it first appears. A resolver in `agent/tools/` that returns only non-deferred tools adds no catalog tools. Once a session has a catalog tool, it keeps it, even after a resolver stops returning the entry that brought it.

#### `eve__search`

`eve__search({ query, limit? })` returns the best matches, up to `limit` (default 10, at most 50). `query` is required and must contain a word. It isn't a regular expression, and eve ignores characters that can't appear in a name, such as a leading `^`.

| Match          | Fields                                                                                     | Use with         |
| -------------- | ------------------------------------------------------------------------------------------ | ---------------- |
| Tool           | `tool` name, `description`, and a TypeScript `signature` rendered from its schemas         | `eve__tool`      |
| Deferred skill | `skill` name, `description`, and the `path` of its `SKILL.md` when it has supporting files | `eve__skill`     |
| Event          | `source`, `event` name, `description`, and a `signature` of the `eve__subscribe` call      | `eve__subscribe` |

A very long signature drops its property descriptions before any property name. Next to `results`, `searched` counts the entries the query covered, and `remaining` counts the matches past `limit`. A connection behind sign-in counts as its one sign-in result, and an unavailable connection counts as none.

Tools and skills rank together, in tiers:

1. An entry whose name is exactly the query.
2. An entry whose name after its last `__` is the query, such as `linear__create_issue` for `create_issue`.
3. The tools of a connection named by the query, so `eve__search({ query: "linear" })` lists the `linear` connection's tools first.
4. Entries whose names, or names after their last `__`, start with the query.
5. Keyword matches in names, parameters, and descriptions. One-letter and filler words such as `a` and `the` don't count unless the query has nothing else.

A query whose first word contains `__` searches one namespace: everything before its last `__`, without trailing underscores. `eve__search` keeps names under `<namespace>__` and anything named exactly the namespace, such as a connection's sign-in entry, then ranks them by the whole query. `eve__search({ query: "linear__" })` returns only the `linear` connection's tools, or its sign-in result. Connections that can't own names in that namespace don't appear in `unavailable`. A namespace that matches nothing fails with the closest connection names.

Event results name a channel or an MCP connection that offers subscriptions. `eve__search({ query: "subscriptions__github__" })` lists one source's events, and words such as `github check suite` rank them with everything else. A channel's events come from its `catalog`, which `eve__search` reads, calling it if it is a function, only when a search covers that channel. A channel whose `catalog` function fails appears under `unavailable`, and matches from everything else still return. An MCP connection's events come from its server's `events/list`, which `eve__search` calls only when a search covers that connection.

`eve__search` never asks the user to sign in. A connection whose server won't list its tools until sign-in appears as one result named after the connection, such as `linear`. A connection whose tools fail to load, or take longer than 10 seconds, appears under `unavailable`. Its `error` reads, for example, `"crm" did not list its tools within 10s. Try again later.` Matches from everything else still return. An `eve__tool` call on that connection's tools fails with the same error.

#### `eve__tool` and `eve__skill`

- `eve__tool({ name: "linear", input: {} })`, with a connection's own name, asks the user to sign in when the connection's tools need it. It returns once the tools can be listed, so the next `eve__search` finds them. If the server lists its tools without sign-in, it confirms they are available without asking.
- `eve__tool({ name, input })` calls the entry named `name` with `input` (pass `{}` when the tool takes no arguments). A connection tool's name is `<connection>__<tool>`, such as `linear__list_issues`. A call fails with the entry's signature when the input fails its schema, and with the closest names when the name is unknown. A skill's name fails with a reminder to use `eve__skill`. When the server asks for the user's authorization, the call asks the user to sign in and waits until sign-in completes.
- eve cancels a connection tool call that the server doesn't answer within 5 minutes. The call fails with an error such as `"linear" did not answer list_issues within 5 minutes. It may still have run, so check before you retry.` A tool that changes data may already have made the change.
- `eve__skill({ name })` loads the named skill, deferred or not, and returns its instructions. An unknown name fails with the closest skill names. A tool's name fails with a reminder to call it with `eve__tool` or directly. A connection's name says to find its tools with `eve__search({ query: "<connection>__" })`.

If the model calls a known deferred tool directly by name with valid JSON object input (or empty input) instead of wrapping it in `eve__tool`, eve silently recovers the call through `eve__tool`. Once `eve__tool` or `eve__skill` resolves its entry, the call runs like a direct call. Approval policies, workflow tools and tasks, agents, `endsTurn`, `toModelOutput`, hooks, and stream events all see the entry's own name and input, such as `linear__list_issues`. Only model history records `eve__tool` or `eve__skill`. Loading a skill emits `call.requested` with `capability: { kind: "skill", name }`, then `call.settled`.

#### What the model is told

eve lists what the model can reach in an append-only context message, not the system prompt. The message lists:

- which kinds of deferred entries exist
- up to 20 namespaces, the first `__` segment of deferred names, such as `sre` for `sre__list_alerts`
- up to 20 connections with their descriptions

The listing never names a deferred entry, so static deferred entries stay out of context until `eve__search` finds them. A later step appends the listing again only when it changes. When a dynamic resolver adds a deferred tool or agent mid-session, eve appends one more short message naming up to 20 added entries (then a count) without descriptions or signatures, pointing to an exact-name `eve__search`. Entries present on the session's first step, or on the first step after compaction, aren't named, and an entry that disappears or returns isn't announced again.

#### Reserved `eve` names

The tools eve adds itself live in the `eve` namespace: `eve__search`, `eve__tool`, `eve__skill`, `eve__task_wait`, `eve__task_cancel`, `eve__reply`, `eve__subscribe`, and `eve__subscription_stop`. No tool, subagent, skill, connection, or extension mount, static or dynamic, may be named `eve` or start with `eve__`. The compiler rejects an authored tool, skill, connection, or mount with such a name, such as `agent/tools/eve__search.ts`. eve rejects an authored subagent when the agent loads, and a dynamic entry when its resolver returns it. Any other name is free, including `search` and `execute`.

### `eve__task_wait` and `eve__task_cancel`

eve adds `eve__task_wait` and `eve__task_cancel` when the agent has a tool that runs or promotes calls as [tasks](/docs/tools/tasks) (the built-in `agent` and `bash` tools, declared subagents, remote agents, `agentRouter()`, the `workflow` tool, or authored `task`/`serve` workflow tools). Task guidance is appended once the session starts its first task. There is no add command.

- `eve__task_wait({ timeoutSeconds? })` waits until any task has a result, a new message arrives, or `timeoutSeconds` pass. It returns at once when a result is already waiting. The turn stays running, not paused, because `turn.paused` only reports approvals, questions, and other requests for input. Results arrive in a `<task_result>` message right after it returns. Waiting never stops a task.
- `eve__task_cancel({ taskId })` stops a task's current work and says so. When the task already finished or is an idle [resumable task](/docs/tools/workflows#resumable-tasks-serve), it says the task had no work to stop. An id that names no task fails with `UNKNOWN_TASK`. Cancelling an agent task ends it; other resumable tasks stay available after a cancel.

### `eve__subscribe` and `eve__subscription_stop`

eve adds these two tools to the root agent when a channel defines `experimental.subscriptions` (`catalog` and `onEvent`) or an MCP connection enables `experimental.events`, and adds `eve__search` with them so the model can find the events. Subagents do not get them. A channel and a connection that both offer subscriptions cannot share a name, and the build fails if they do.

- `eve__subscribe({ source, event, input, ttlMs })` subscribes the session to future events from a channel or connection. The tool's description and schema name no sources or events and do not change with their number, so a channel with hundreds of events adds nothing to each step. The model finds event names and each event's `input` with [`eve__search`](#eve__search). An event the source does not emit fails with the closest event names. See [Let sessions subscribe to events](/docs/channels/custom#let-sessions-subscribe-to-events) and [MCP connection events](/docs/connections/mcp).
  Approvals, hooks, and traces see every subscription as a call to `eve__subscribe`. For a connection's subscription the connection's approval policy applies.
- `eve__subscription_stop({ id })` ends a subscription. For a connection's subscription it runs through the connection's approval policy.

Review these tools before production use. Disable, wrap, restrict, or require approval for any tool that can access the filesystem, network, shell, or sensitive data.

## Opt-in framework tools

These tools are not added by default. Add only the ones the agent needs, and remove the file to remove the tool; `disableTool()` is unnecessary.

### `ask_question`

`ask_question` lets the model ask the user one question, optionally with two or three options, and waits for the answer. [Human-in-the-loop](/docs/human-in-the-loop#questions) covers its input, results, and how channels show it. Add it:

```sh
eve add tool/ask_question
```

```ts title="agent/tools/ask_question.ts"
import { askQuestion } from "eve/tools/ask_question";

export default askQuestion;
```

`ask_question` is a [workflow tool](/docs/tools/workflows) that calls `ctx.ask()`. A steering message that doesn't answer the question withdraws it, and the model reads `{ interrupted: true }` as `Stopped early because a new message arrived.`, then the message. In a session that cannot request input, such as a [markdown schedule](/docs/schedules#markdown-form-fire-and-forget), the result is `{ status: "unavailable" }` and the model continues on its own judgment.

### `glob`

`glob` finds sandbox files by glob pattern. It searches the workspace root unless the model passes a directory, which accepts the same paths as `read_file`. Add it:

```sh
eve add tool/glob
```

```ts title="agent/tools/glob.ts"
export { default } from "eve/tools/glob";
```

Customize it by wrapping the framework definition:

```ts title="agent/tools/glob.ts"
import { defineTool } from "eve/tools";
import { glob } from "eve/tools/glob";

export default defineTool({
  ...glob,
  description: "Find project files by glob pattern.",
});
```

### `grep`

`grep` searches sandbox file contents with a regular expression. It searches the workspace root unless the model passes a directory or file inside the workspace. Add it:

```sh
eve add tool/grep
```

```ts title="agent/tools/grep.ts"
export { default } from "eve/tools/grep";
```

Customize it by wrapping the framework definition:

```ts title="agent/tools/grep.ts"
import { defineTool } from "eve/tools";
import { grep } from "eve/tools/grep";

export default defineTool({
  ...grep,
  description: "Search project files with a regular expression.",
});
```

Inputs are `pattern`, optional `path`, `glob`, `ignoreCase`, `literal`, `context`, `limit`, and `outputMode`. Omit `outputMode` to list matching paths (`files_with_matches`); `content` returns matching lines and `count` returns per-file totals. Identifier-like patterns match literally unless `literal: false` is explicit. The default limit is 50 rows, capped at 200, with additional byte and line bounds.

Relative paths resolve against the workspace root; `$HOME` paths, parent traversal, and symlinks outside it are rejected. When the sandbox has ripgrep, results respect `.gitignore`; otherwise they don't. Results contain `content`, `matchCount`, `outputMode`, `path`, and `truncated`.

### `no_reply`

`no_reply` ends the turn without a reply. It fits a scheduled check that finds nothing to report, or an action the agent already took is the whole answer. The model calls it with an optional `{ reason }`, which stays in session history and traces and is never sent. Channels and schedule sends post nothing, and later turns see that the agent chose to stay quiet. Add it:

```sh
eve add tool/no_reply
```

```ts title="agent/tools/no_reply.ts"
import { noReply } from "eve/tools/no_reply";

export default noReply;
```

`no_reply` is a `defineTool` tool with [`endsTurn: true`](/docs/tools#end-the-turn-after-a-tool-call), so the turn ends once it succeeds, after any other tool calls in the same step settle. Only root sessions receive it. Slack clears the thread status when the turn completes.

Without `no_reply`, a root session also accepts an empty model reply with `finishReason: "stop"` and completes the turn without a final message. Use `no_reply` to record an explicit choice to stay quiet, with a reason. Delegated sessions retry an empty reply up to three times and report a failure if it stays empty, so the caller can act on it.

### `sleep`

`sleep` pauses the current turn and resumes it later, without keeping the application runtime running. The wait survives restarts. The model calls it with `{ seconds }`. Concurrent calls run in parallel, and the turn resumes after the longest wait. A steering message, the default for a new message, ends the wait early: the model reads `{ interrupted: true }` as `Stopped early because a new message arrived.`, then the message. Add it:

```sh
eve add tool/sleep
```

```ts title="agent/tools/sleep.ts"
import { sleep } from "eve/tools/sleep";

export default sleep;
```

Cap each wait with `createSleep({ maxSeconds })`:

```ts title="agent/tools/sleep.ts"
import { createSleep } from "eve/tools/sleep";

export default createSleep({ maxSeconds: 15 * 60 });
```

Customize it by wrapping the framework definition:

```ts title="agent/tools/sleep.ts"
import { defineWorkflowTool } from "eve/tools";
import { sleep } from "eve/tools/sleep";

export default defineWorkflowTool({
  ...sleep,
  description: "Pause before checking an external operation again.",
});
```
