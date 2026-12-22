### Facts

Each entry in `facts` is an event, and events are grouped into families. Most events open, update, or end an item, such as a turn or a call. Informational events, such as `usage.recorded` and `child.sent`, add data without opening anything that must end. Every event carries `type` and `data`, and most carry a `scope` naming the turn, run, task, or context change it belongs to.

| Family        | Events                                                               | What it is                                                                                                                                                                                                                                                                                                                                                       |
| ------------- | -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `session`     | `session.started`, `session.ended`                                   | The session. `session.started` carries `runtime`, `parent` for a child session, `predecessor` when the session [replaced a stranded one](/docs/concepts/execution-model-and-durability#what-a-replacement-session-receives), and `trace` when traced. `session.ended` has `outcome` `"completed"` or `"failed"`.                                                 |
| `delivery`    | `delivery.admitted`, `delivery.consumed`, `delivery.settled`         | One accepted message, answer, control, or callback. `delivery.consumed` carries the `parts` a turn received, and any `history` the delivery imported; `delivery.settled` reports what became of it.                                                                                                                                                              |
| `turn`        | `turn.started`, `turn.paused`, `turn.settled`                        | A turn. `turn.paused` lists the requests for input it's `awaiting`. `turn.settled` has `outcome` `"completed"`, `"failed"`, or `"cancelled"` and, when completed, the `reply` part ids.                                                                                                                                                                          |
| `model`       | `model.requested`, `model.started`, `model.retried`, `model.settled` | One model run, for a turn or a context change. `model.started` names the `modelId` and `attempt` for each attempt. `model.retried` records a failed attempt that runs again. `model.settled` carries `outcome`, `finishReason`, and `responseModelId`, the model that answered (through the AI Gateway, the served model, such as a fallback model).             |
| `content`     | `content.completed`                                                  | One finished part of output: `kind` `"text"`, `"reasoning"`, `"result"`, or `"file"`, its `value`, and its `phase`: `"reply"` or `"narration"`.                                                                                                                                                                                                                  |
| `call`        | `call.requested`, `call.started`, `call.settled`                     | One tool, agent, or skill call. `call.requested` names the tool, agent, or skill in `capability` (`remote: true` for a remote agent, `hidden: true` for a tool with `label: false`) and its `input`. `call.started` carries `taskId` for a task and `clearedBy` when an approval or policy let it run. `call.settled` carries `outcome` and `output` or `error`. |
| `task`        | `task.started`, `task.ended`                                         | Work that outlives the call that started it, such as an agent tool's child session. See [Task events](#task-facts).                                                                                                                                                                                                                                              |
| `interaction` | `interaction.opened`, `interaction.settled`                          | A person's approval, question, budget prompt, or sign-in.                                                                                                                                                                                                                                                                                                        |
| `response`    | `response.submitted`, `response.admitted`, `response.settled`        | One answer to a request for input, tied to the delivery it arrived in.                                                                                                                                                                                                                                                                                           |
| `child`       | `child.opened`, `child.sent`                                         | A child session a call opened. `child.opened` carries its `sessionId`, `name`, and `stream` path. `child.sent` links a delivery the child accepted, as `childDeliveryId`, to the `callId` that sent it.                                                                                                                                                          |
| `context`     | `context.started`, `context.settled`                                 | A context change: `kind` `"compaction"` or `"clear"`.                                                                                                                                                                                                                                                                                                            |
| `sandbox`     | `sandbox.stopped`                                                    | Raw compute and network usage reported by a sandbox provider when one run stops.                                                                                                                                                                                                                                                                                 |
| `usage`       | `usage.recorded`                                                     | Model spend, tied to the run, call, or context change that spent it.                                                                                                                                                                                                                                                                                             |
| `data`        | `data.emitted`                                                       | App-defined structured data emitted by a hook, tool, or server session handle, carrying `kind`, `value`, and optional `id` for in-place reconciliation within its session or turn scope.                                                                                                                                                                         |

A call's `owner` says what made it: a model run (`{ runId }`), the call it runs inside (`{ callId }`), or its turn (`{ turnId }`) for a call no model run asked for. A part names the `runId` of the model run that wrote it. A part its turn wrote without one has no `runId`, and its `scope.turnId` names the turn.

Progress records come in three types:

- `content.delta`: a text or reasoning delta for a `partId`.
- `call.input`: a raw tool-input delta for a `callId`.
- `call.progress`: a preliminary output snapshot for a `callId`.

A call's label is `capability.label` before execution, `call.progress.data.label` in a progress snapshot, and `call.settled.data.label` at completion; `call(view, callId)?.label` reads the final one. A prompt's heading is `request.title`.

The conversation is a chain of turns. Each `turn.started` names the turn it `follows`, or `null` for a first turn. A completed `context.settled` can change the conversation with `selects`: `null` empties it, as a clear does, and `{ turnId }` makes that earlier turn the newest, leaving out the turns after it. The next turn then follows the selected turn. Because either can name any earlier turn, read the conversation with `conversation(view)` instead of assuming it holds every turn in order.

The full catalog, its outcome sets, and TypeScript types are exported from `eve/events`, along with the shared fold and queries over [opaque session snapshots](#query-session-state):

```ts
import { FACT_CATALOG, foldEvents, activeTurn, reply } from "eve/events";
```

The family-specific arrays `SESSION_OUTCOMES`, `DELIVERY_OUTCOMES`, `TURN_OUTCOMES`,
`MODEL_OUTCOMES`, `CALL_OUTCOMES`, `TASK_OUTCOMES`, `INTERACTION_OUTCOMES`,
`RESPONSE_OUTCOMES`, and `CONTEXT_OUTCOMES` list the outcomes known to this release.
`TERMINAL_OUTCOMES` maps terminal fact types to those arrays. `isTerminal(fact)`
narrows a fact to one that ends its entity; it does not test whether the whole
session has ended. These helpers come from `eve/events`.

#### What a later release can add

Within stream version 27, a later minor release can add:

- informational event types, such as a new family or a row update like `model.retried`;
- progress record types;
- optional fields;
- outcomes, interaction kinds, context-change kinds, displays, and option styles;
- call owners. A call whose owner a reader doesn't know still belongs to the session.

A new event type is never the only way an item opens or ends. A minor release never removes or renames an event type or field, and never adds a required field. It never changes what an event means or whether it opens, updates, or ends its item. Any other change is a new stream version, which readers refuse.

Readers ignore event types, progress types, and fields they don't know. An ending event with an unknown outcome still ends its row and keeps the outcome as sent. The TypeScript types name only current values, so keep a default branch when you switch on an outcome, kind, display, or style.

After a reconnect, `foldEvents` skips positions it has already seen. It ignores a repeated start or end of a row it holds, and an update can't reopen an ended row. It doesn't deduplicate progress and usage at new positions.

`createStreamChecker()` from `eve/events` checks a stream against these lifecycle rules, one stored line at a time from the first: an item is introduced before a fact names it by ID or owner, it ends once with an outcome from its set, and a session has one open turn at a time. `check(line, position)` returns the line's violations, each with its `rule` and a `message`, and skips a position it has already checked. It checks how facts relate, not their fields, so pass records shaped as their types describe.

`session.started` and `turn.started` carry an optional `data.trace` with W3C trace coordinates: `traceId`, `spanId`, and `traceFlags`. Use them to correlate stream consumers, such as eval reporters, with an observability backend. An uninstrumented target omits it.

### Streamed output

`content.delta` and `call.input` carry only new text; accumulate them in stream order per `partId` or `callId`. eve may merge adjacent deltas for the same part or call without changing the text or its order. `content.completed` carries each finished part's final value. A reader that reconnects without its accumulated text can wait for it instead of replaying deltas.

A streamed tool input's `call.input` records precede its `call.requested`. The client shows the possibly incomplete JSON as a `tool` part with `state: "streaming"` and its `inputText`, then as `state: "requested"` with the validated `input`. When the model calls an unknown tool or sends input that fails validation, `call.requested` carries an `inputError` instead of `input`, and the call settles `failed` without running. Direct calls to a known deferred tool with valid JSON object input (or empty input) are an exception: eve silently recovers them through `eve__tool` and runs the resolved tool normally.

`call.progress` carries one complete preliminary output snapshot from an authored async-generator tool or an MCP `notifications/progress` update (`{ progress, total?, message? }`). Treat snapshots for a `callId` as last-write-wins; `call.settled` carries the final output. Provider-executed tool progress doesn't appear as `call.progress`.

A call through [`eve__tool` or `eve__skill`](/docs/concepts/built-in-tools#eve__search-eve__tool-and-eve__skill) is reported as a call to the entry it names. Its `call.requested` carries that entry's name and input, such as `linear__list_issues`. An `eve__skill` call has `capability: { kind: "skill", name }`. The task controls `eve__task_wait` and `eve__task_cancel` have `kind: "control"`, and activity views usually leave them out, as they do calls with `hidden: true`. `showsActivity(call)` from `eve/events` applies both rules. A `call.input` that announces a call carries the same `kind` beside its `name`. Calls through `eve__tool` or `eve__skill` publish no `call.input`, because eve knows the entry only once the input is complete.

Note: consider the privacy, confidentiality, and user-experience implications for displaying, storing, or transmitting reasoning content in your application.

### Replies and narration

Each text part's `content.completed.data.phase` is `"reply"` for the turn's answer. It's `"narration"` for text written on the way to more work, such as before a tool call. `turn.settled.data.reply` lists the reply's part ids, so a reader that needs only the answer can wait for the turn to end. In a hook or channel handler, `reply(ctx.view, turnId)` returns them. A turn that requested an output schema reports the structured result as a `content.completed` with `kind: "result"`.

`usage.recorded` records spend once per answer a model run receives (`owner: { runId }`). An answer eve discards still counts, since the provider billed it: an empty answer eve asks for again records its usage with the `model.retried`, and an answer that fails the run, such as a `content-filter` one, records its usage after the failed `model.settled`. `usage.recorded` also records once per delegated call for what the called agent spent (`owner: { callId }`). A compaction summary run belongs to its context change. Its usage stays counted even when a hook cancels the turn as compaction finishes. Spend a task reports after its calls end has no `owner` and has `kind: "delegated-late"`. `usage(view).total` returns the sum of the session's records. `costUsd` is absent when no record reported a cost. The usage window that [`limits.sessionUsage`](/docs/agent-config#runtime-limits) reads starts at that total on the line where the session's own budget prompt is accepted.
