### Deliveries and responses

A delivery is anything that reaches a session: a message, an answer, a control such as `cancel` or `end`, or a sign-in callback. `delivery.admitted` records it with the sender in `principal` and its `source`. When a turn takes in a message, `delivery.consumed` carries the `parts` it received and any imported [prior history](/docs/channels/eve#start-from-prior-history) in `history`. Parts hold text and file metadata, without raw bytes or sandbox paths. Every delivery ends with exactly one `delivery.settled`, except after a degraded termination (see below):

| Outcome          | Meaning                                                                                 |
| ---------------- | --------------------------------------------------------------------------------------- |
| `handled`        | The turn that took it in ended.                                                         |
| `awaiting-input` | The turn paused for an approval, question, or sign-in. A later answer resumes the turn. |
| `applied`        | A control or answer took effect.                                                        |
| `ignored`        | It had nothing to act on, or a cancel or clear ended its turn before the turn read it.  |
| `refused`        | Its sender may not do what it asked; `reason` says why.                                 |
| `failed`         | It couldn't be handled, such as when the session ended first.                           |

`POST /eve/v1/session/:sessionId` returns the message's `deliveryId`. A client resuming from an old cursor uses it to find the `delivery.settled` that ends its response. Steering and coalesced messages each keep their own delivery. An answer-only delivery stops on its own `delivery.settled`.

Ending a stranded session records the end's `delivery.admitted` and `delivery.settled` before the session ends, with `session.ended.data.cause.deliveryId` naming that delivery. The recorded control is `source: { control: "reset" }`.

A control that the session's eve version doesn't support, such as one added in a later release, settles `failed` with a `reason` that names it. Sessions started by eve versions without this check drop the control, and its delivery never settles.

When someone other than the turn's caller sends an answer and a message together, they become separate deliveries. The answer reaches the waiting turn, and the message keeps the receipt and waits. Follow the answer through the request it answers.

To follow an accepted receipt in a client view, use `delivery(view, receipt.deliveryId)` from `eve/events`:

| Observation          | Meaning                                                                                   |
| -------------------- | ----------------------------------------------------------------------------------------- |
| `undefined`          | The delivery has not been observed in this view. Acceptance can precede stream admission. |
| `status: "admitted"` | Admitted but not yet consumed; `queue(view)` lists these while the session is open.       |
| `status: "consumed"` | A turn took the input; `turnId` identifies it.                                            |
| `status: "settled"`  | The delivery ended; `outcome` says how.                                                   |

A `session.ended` event also ends the wait. A degraded termination may not record every ending, so a retained delivery can still say `admitted` or `consumed`. Don't wait for another `delivery.settled` on a closed stream.

Client views retain observed history; hook and channel views can prune older finished deliveries. An ID without an accepted receipt can't distinguish an unknown delivery from one not yet admitted. `Delivery.result().status` describes a finished request (`completed`, `awaiting-input`, `failed`, or `cancelled`), not a live readiness state.

### Turns and interactions

A turn waiting for an approval, question, or sign-in pauses rather than ends. `turn.paused.data.awaiting` lists the requests it waits on, as `{ interactionId }`. No event announces the turn resuming: the next event under it, such as `model.requested`, shows it's running. Only `turn.settled` ends it. A turn waiting on its own work, such as its tasks, stays running.

The same pause can be reported more than once, such as when a message arrives that doesn't resume the turn. To notify someone once per pause, compare `awaiting` with the last one you saw.

Approvals, questions, and sign-ins raised directly by the turn or its inline calls pause the turn. A request relayed from a task pauses that task, not the parent's task wait: the parent still reports it in `turn.paused` when no inline work is running, while its `eve__task_wait` timer keeps firing and answering the request doesn't resume the parent model. An answer arrives in a new delivery: `response.submitted` records it, and `interaction.settled` confirms the decision. Relayed requests carry `origin` coordinates for the asking call. Steering can withdraw a pending request, and cancellation interrupts it. A submitted answer isn't necessarily applied. Its `response.settled` reports the result:

| Outcome                  | Meaning                                       |
| ------------------------ | --------------------------------------------- |
| `applied`                | The answer decided its request.               |
| `refused`                | A response policy rejected it.                |
| `withdrawn`, `abandoned` | The request ended another way.                |
| `expired`, `failed`      | The answer didn't apply for any other reason. |

### Task facts

A call to a tool that runs as a task keeps working after the model gets a receipt. Task tools include agent tools, `agentRouter()`, the `workflow` tool, and workflow tools that define [`task(input, ctx)`](/docs/tools/workflows#run-calls-as-tasks-task) or [`serve(receive, ctx)`](/docs/tools/workflows#resumable-tasks-serve). `task.started` reports the task once, with its `taskId`, `name`, `kind` (`"agent"` for an agent tool, `"tool"` otherwise), and the call that started it. Each call the task serves, including later calls that reach a resumable task by its `taskId`, publishes `call.started` with that `taskId` and its own `call.settled`. Calls that share one reply reference the first call's output with `outputOf`.

`task.ended` reports the task's end, including immediate cancellation of agent and one-shot tasks. Its `outcome` is `"completed"`, `"failed"`, or `"cancelled"`. The final event is `task.ended`, not `task.settled`, because the task ends once while each call it serves ends separately. Results reach the model as a message in its history, so read outcomes from `call.settled`.

`child.opened` announces a child session. Ending a call doesn't end that session; later calls with the same `taskId` can reach it. The turn keeps running while its tasks work. See [Tasks](/docs/tools/tasks#turns-wait-for-their-tasks).

`child.sent` records each delivery a child accepted for one of this session's calls, after the child returns its receipt. It opens nothing. The delivery's events are on the child's stream under `childDeliveryId`, and the call's outcome is its `call.settled`. A remote agent on an earlier protocol returns no receipt, so its deliveries have no `child.sent`.

### Failures and cancellation

Before the next model request, eve repairs a local tool call in saved history that has no recorded result. It adds an error result that says the outcome is unknown, so the model checks external state before repeating side effects. The repair never runs the old call or closes work held by approvals, sign-in, workflows, or tasks. eve leaves SDK approvals and duplicate call IDs unchanged, and leaves provider-executed calls unchanged while their results can still arrive. Anthropic returns the result of a server tool called beside local tools, such as `web_search`, at the start of the next response. Once anything else follows those local results, such as a new message or a retry note, that result can't arrive, and eve repairs the server call like a local one.

A failed model run, turn, or session carries `error: { code, message, id?, hint? }` on its `model.settled`, `turn.settled`, or `session.ended`. `id` is a support id that eve's server logs also carry, and `hint` is a remedy when eve recognizes the failure.

When a turn's step fails every Workflow retry with an error outside the model and tool paths, such as a storage write that keeps failing, the turn settles `failed` with code `TURN_FAILED`, a fixed message, and an `id`. The thrown error can carry request content, so eve keeps its message and details off the stream and off its own log line for the failure, which records that `id` and the error's class name. Workflow's own step-failure log still includes the error's stack. A turn cancelled while its step was retrying settles `cancelled` instead.

A turn that ends closes what it left open in the same line. Running calls and open requests for input end `interrupted`, and their pending answers end `withdrawn`. A task can outlive its turn and stays open.

A session that fails ends its turn `cancelled`, because the session failed, not the turn. The error is on `session.ended`, and `failure(view, turnId)` reads it for that turn. Built-in channels post one notice for it.

When cancellation or clear ends a turn, input queued inside it but not yet read ends `ignored` and doesn't carry into the next turn. Messages the session holds for a later turn aren't part of that unread input.

A cancelled turn isn't a failure. It ends with `outcome: "cancelled"` and a `cause` naming the cancel delivery, and the session accepts the next message normally. What the turn streamed stays on the stream. Session history keeps the accepted user input and finished work and discards incomplete assistant output. Tool calls the cancellation stopped stay in history, each answered as cancelled, so the model sees that the work started and stopped.

When a model call fails transiently before publishing anything, the run records `model.retried` and tries again. Once it has published output, the run ends `abandoned` with its unfinished calls, and a new run tries again.

A provider `content-filter` response fails the run and turn with `MODEL_CALL_FAILED` and a `hint` to review the request against the provider's content policy. eve doesn't retry it; deltas already streamed stay visible, and the session can receive another message. A refusal note replaces the turn's input in conversation history, and the refused response's partial output stays out of history. Completed tool calls and their results stay, so the model knows which actions already ran. Removing the input doesn't guarantee recovery: retained history or tool results can still trigger the provider's filter. Other failed model calls keep the turn's input in history.

OpenAI's `cyber_policy`, `bio_policy`, and `invalid_prompt` refusals, and Azure OpenAI's `content_filter` prompt refusal, also fail only their turn, with `MODEL_CALL_FAILED`, and the session can receive another message.

When a provider rejects a request as longer than the model's context window before output has been emitted, the default harness reactively compacts history and retries once. If output was already emitted, compaction cannot shrink history, or the retry still overflows, only that turn fails—with `MODEL_CALL_FAILED` (and a `hint`) or a compaction failure such as `COMPACTION_FAILED`—and the session can receive another message. [Compaction](/docs/concepts/default-harness#compaction) explains how eve keeps requests under the window.
