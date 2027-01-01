## Send a follow-up message

After the turn ends, POST a follow-up to the session's messages endpoint:

```bash
curl -X POST http://127.0.0.1:2000/eve/v1/session/<sessionId> \
  -H 'content-type: application/json' \
  -d '{"message":"Now send the short version."}'
```

The follow-up continues the same session, with the same history and state. A follow-up accepts exactly one of `message` or `answers`. Send `answers` to answer open requests by ID:

```bash
curl -X POST http://127.0.0.1:2000/eve/v1/session/<sessionId> \
  -H 'content-type: application/json' \
  -d '{"answers":[{"interactionId":"req_A","optionId":"approve"}]}'
```

Message sends default to `turnPolicy: "steer"`: the new message joins the running turn instead of waiting for it. [Message delivery and steering](/docs/concepts/execution-model-and-durability#message-delivery-and-steering) explains when it applies.

By default (`defaultSteeringHarness`), a steering message detaches foreground `execute` workflow calls (without open `ctx.ask()` prompts), `bash`, and Code Mode to the background so the model reads the new message immediately and can stop detached work with `eve__task_cancel`; customize this policy with [`defineHarness({ steerWork })`](/docs/experimental/harness). When an `execute` call has an open `ctx.ask()` prompt (or `steerWork` returns `"cancel"`), steering aborts [`ctx.abortSignal`](/docs/tools/workflows#stop-early-for-a-new-message) and withdraws the question; `ask_question` and `sleep` also stop early. Steering ends an `eve__task_wait` without interrupting working tasks, except that a non-matching message from the turn's person stops a subagent task waiting on an unanswered prompt and withdraws its prompt.

By default, only the turn's own caller steers it; another caller's message waits for the turn to end. `turnPolicy: { mode: "steer", principal: "retain" }` lets another signed-in person's message join the running turn, which retains its caller. See [A turn runs as one principal](/docs/concepts/security-model#a-turn-runs-as-one-principal). Channels and TypeScript `Session.send(...)` calls can pass `turnPolicy: "queue"` to let the active turn finish first. Structured `answers` answer the requests they name.

Answer a human-in-the-loop approval with the channel's Approve or Deny controls; text that doesn't match an option approves nothing. Such text from the person the turn serves steers the turn and cancels the approval, even with `turnPolicy: "queue"`. The turn can't end until that person acts. From anyone else, it waits until the turn ends. Calls already approved in the batch still run. Cancelling the turn withdraws the approval, and a later answer to it approves nothing.

A pending prompt accepts a plain-text answer. Prompts include a `ctx.ask()` question from a tool such as `ask_question`, a tool approval, and the budget prompt, including ones proxied from a subagent. A message answers the first open prompt, as described in [Several requests at once](/docs/human-in-the-loop#several-requests-at-once). A reply matching one of its options, such as `approve` or `deny`, counts as pressing that option. Any message counts when the prompt allows free text. Send one message per prompt to answer several. On the stream, such a message is a delivery whose `response.submitted` answers the prompt. A message that doesn't answer the first open prompt follows the normal `turnPolicy`. Use structured responses to target requests unambiguously.

A structured response matches any pending request by ID, not only the newest batch. It becomes stale once that request is answered, cleared, or cancelled. eve delivers a stale response to the model as a new user message, and the model decides whether the old selection still matters. A stale approval never authorizes the earlier tool call; the model must request the action and approval again if still needed.

One delivery can answer requests from several batches. Each answer stands as it arrives (`response.admitted`), and a later answer to the same request replaces it until the request is decided. A batch of approvals the model requested in one step is decided together once each has an answer. The approved calls then run, and the model reads their results next. Partial answers stand until the rest arrive. A message that steers the turn instead applies the answers already given and withdraws the rest. An answer a response policy weighs stays `response.submitted` until the policy allows it (`response.admitted`) or refuses it (`response.settled`).

When steering interrupts model generation, the interrupted run ends `interrupted` with any usage the provider reported. The new message's `delivery.consumed` and the next `model.requested` for the same `turnId` follow.

Messages from one sender keep their arrival order and may be folded into one input at the next boundary. Another sender's messages are read at a later boundary, and start their own turn if the turn ends first. A message accepted after the turn ends starts the next turn.

## Cancel the in-flight turn

POST to the session's cancel endpoint to stop the running turn. The body is optional; pass `turnId` (in the `scope` of every event that belongs to a turn) to cancel only the turn you observed:

```bash
curl -X POST http://127.0.0.1:2000/eve/v1/session/<sessionId>/cancel
# {"ok":true,"sessionId":"<sessionId>","deliveryId":"delivery_cancel"}
```

The route returns `202` with the `sessionId` and the cancel's `deliveryId`, and cancellation completes asynchronously. Confirm it on the stream as `turn.settled` with `outcome: "cancelled"` and a `cause` naming that delivery. Each cancelled child session reports its own cancellation on its own stream. A cancel without a `turnId` guard also stops working tasks, including between turns, with `task.ended` events.

A live idle session accepts a cancel as a no-op. A `turnId` guard for a different turn, including `turnId: null` for no observed turn, can't cancel unrelated work. The cancel's `delivery.settled` reports `applied` or `ignored`. An unknown or terminal session returns `409 session_not_active`, not a separate `no_active_turn` result.

Custom channel routes request the same cancellation through
`from(address).cancel()` or `attachSession(sessionId).cancel()`. See
[custom channels](/docs/channels/custom#channel-operations-and-session-handles).

## Compact, clear, and end

Session controls are addressed by session ID and accept no continuation token:

```bash
curl -X POST http://127.0.0.1:2000/eve/v1/session/<sessionId>/compact
curl -X POST http://127.0.0.1:2000/eve/v1/session/<sessionId>/clear
curl -X POST http://127.0.0.1:2000/eve/v1/session/<sessionId>/end \
  -H 'content-type: application/json' \
  -d '{"reason":"Start over"}'
```

Compaction summarizes history without adding a user message. If a turn is active, eve queues the request until that turn ends. User-role instructions are ordinary history and may be summarized, and eve adds them again before the next model call; system-role instructions stay outside it. Recalled [memory](/docs/memory) stays outside history, so the summary never includes it, and a memory provider can capture history before compaction rewrites it. On the stream, compaction is a context change: `context.started` and `context.settled` with `kind: "compaction"`, around the summary's model run. If summarization fails before a checkpoint, the compaction ends `failed` and the session keeps its previous history.

Clear removes model-message history in place, including static and dynamic user-role instructions. It keeps the session identity, system-role instructions, tools, skills, [`defineState`](/docs/concepts/state) values, limits, and sandbox. eve adds user-role instructions again before the next model call. Clear doesn't delete data from a memory provider's external store, and the next turn recalls again. Approvals, the session-limit prompt, and sign-ins the cleared history asked for are withdrawn. Unlike a compaction, clear doesn't wait for a running turn. It cancels the turn, which ends `cancelled`, stops the calls it waits on, and ends working tasks with `task.ended`. A stopped task never reports into the cleared conversation. On the stream, clear is a context change with `kind: "clear"`.

A cancel stops turns, not a compaction or clear. A cancel that arrives while either runs ends `ignored`, and the compaction or clear finishes. A cancel, clear, or compact sent to a prewarmed session before its first message ends `ignored` once the session starts.

End permanently retires the session ID; create another session for a fresh conversation. Every control returns a delivery receipt when accepted. An inactive target throws `SessionNotActiveError` from a handle or returns `409 session_not_active` over HTTP. Authored [hooks](/docs/guides/hooks#end-the-session-from-a-hook) can also retire a session with `ctx.end()`, which records `session.ended` with `cause: { hook }`.

A [stranded session](/docs/concepts/execution-model-and-durability#stranded-sessions) can't run commands, so clear and compact can't repair it. End still works: eve retires the stranded session and returns the end's delivery receipt. The delivery ends after the session is retired and its addresses are released.

## Reconnect and rewind

The stream is stored, so a consumer can reconnect from its cursor when an HTTP connection ends. A nonnegative `startIndex` is the next line to read. Pass the last line you read plus one to resume, or `0` to rewind to the start.

The stream route serves renewable leases. It sends heartbeats while the stream is quiet, then ends the response with `{"$eve":"stream.lease-ended"}`. The client then reconnects from its cursor. Leases bound each read even when a host doesn't report a client disconnect. A finished session's stream ends with `{"$eve":"stream.ended"}`, so readers stop instead of reconnecting. Leases and heartbeats don't stop the run or appear as session events.

If a reconnect overlaps events you already handled, [`meta.position`](#positions) identifies the duplicates.

```bash
curl "http://127.0.0.1:2000/eve/v1/session/<sessionId>/stream?startIndex=<line>"
```

A negative `startIndex` reads relative to the stream's current tail. For example, `-1` reads the latest line:

```bash
curl "http://127.0.0.1:2000/eve/v1/session/<sessionId>/stream?startIndex=-1"
```

Pass `includeTailIndex=1` for a catch-up read that stops instead of following the live stream. The response carries the `x-eve-stream-tail-index` header, the zero-based position of the last recorded line (`-1` before the first), and ends after that line:

```bash
curl -i "http://127.0.0.1:2000/eve/v1/session/<sessionId>/stream?startIndex=<line>&includeTailIndex=1"
# x-eve-stream-tail-index: <tail>
```

Requests without the parameter get no header. `follow=false` instead bounds the response at the recorded tail on the server and implies the header. A bounded read only reads recorded history, so it also works for a [stranded session](/docs/concepts/execution-model-and-durability#stranded-sessions), whose live stream returns `409 session_stranded`. The TypeScript client exposes this as `stream({ follow: false })`.
