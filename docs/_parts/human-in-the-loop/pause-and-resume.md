## How pause and resume works

Approvals and questions pause and resume the same way:

1. A tool call needs approval, or a workflow tool such as `ask_question` calls `ctx.ask()`.
2. eve emits an `interaction.opened` event for each waiting request.
3. The stream emits `turn.paused` for those requests. After the answer, the turn continues with the same `turnId`.
4. The client answers with `answers`, each naming its `interactionId`, or with a follow-up `message`. A message whose text matches an option ID, option label, or option number answers automatically. This includes approval options such as `approve` and `deny`.

To tell the model why you denied a call, send `text` with the `deny` answer: `{ interactionId, optionId: "deny", text: "Only the three-pack." }`. The model gets the note quoted in the denial result, attributed to the person who denied the call. That person may not be the user. Anyone who can read the session stream sees the note in `response.submitted` and `interaction.settled`.

Cancelling the turn ends its approvals as `interrupted`. The call doesn't run, and a later answer approves nothing.

### Follow-up messages

For `ctx.ask()` questions and prompts passed up from subagents, a follow-up message can answer the first open request; see [Several requests at once](#several-requests-at-once). The message answers when it matches an option or the question allows free text. Otherwise, the message follows the session's `turnPolicy`.

A steering message, the default, aborts the `ctx.abortSignal` of each `execute` workflow tool call that the turn waits on. A question from such a call, such as `ask_question`'s, ends as `withdrawn`. A non-matching message from the person the turn serves also stops any subagent task waiting on an unanswered approval, question, sign-in, or budget prompt, withdrawing that prompt (`superseded-by-message`) so the turn can settle. Subagent tasks that are still working with no open prompt keep running.

For the turn's own approvals, a follow-up message that matches no option steers the turn, even with `turnPolicy: "queue"`, because the turn can't end until the person acts:

- eve withdraws every unanswered approval owned by the turn. The request ends as `withdrawn`, its call ends as `rejected` without running, and the model reads the message next.
- Approvals that already have an answer use that answer, so approved calls still run.
- A message from anyone other than the person the turn serves waits until the turn ends.

### Request kinds

On the stream, each request's `request.kind` is `approval`, `question`, `budget`, or `sign-in`. Its `subject` names the call, task, or turn that the request is about. Clients read the same `request.kind` on an `Interaction` to choose behavior and display. Keep a default branch, because a later release can add a kind.

Traces record each request as an `agent.approval` span that lasts until the request settles, with `agent.approval.kind` set to `tool-approval`, `question`, `budget`, or `sign-in`, and `gen_ai.agent.name` set to the agent that asked. A sign-in span also names its connection in `eve.connection.name`. See [OpenTelemetry trace topology](/docs/observability/otel#trace-topology).

`interactionId` identifies the request to answer, and `call.callId`, when present, identifies its call. Neither ID encodes what the request means.

### Requests from subagents

When a subagent asks for input, its parent session passes the request on as its own `interaction.opened` event. `origin` names the child session and request, and `origin.call` names the child's call. Answer through the parent session. The answer goes straight to the waiting child, without calling the parent model.

A message from the parent agent never answers a subagent's tool approval or session-limit request, even when its text matches an option. Only a person's structured answer, sent through the parent session, answers these requests. The subagent receives the parent's message as an ordinary message:

- The message steers the turn past a waiting approval, which ends as `withdrawn`.
- The message waits behind a session-limit request until a person answers that request.

### Several requests at once

A turn can wait on more than one request. Examples are two `ctx.ask()` questions from `Promise.all` in a workflow tool, or approvals for two tool calls from one step. A follow-up message answers only the first open request:

1. A [runtime limit](/docs/agent-config#runtime-limits) continuation prompt, if one is open.
2. Otherwise, the oldest request, in the order of its `interaction.opened` events.

The message answers that request when it matches one of its options or the request accepts free text. Otherwise, it follows the rules in [Follow-up messages](#follow-up-messages). To answer several requests by text, send one message per request.

When one step calls both a workflow tool, such as `ask_question`, and an approval-gated tool, the question comes first. eve asks for the approval after the workflow tool call finishes.

Text-only channels show one request at a time, in this order, so a reply answers the request the person sees. A [custom channel](/docs/channels/custom#typed-answers) gets that request from `nextPrompt(view)` in `eve/events`. These are Twilio, GitHub, Linear, and all Chat SDK channels. Chat SDK can't tell whether an adapter shows buttons, so this includes Linq, Photon, and adapters with buttons. Native channels with buttons, such as Slack, show every open request, and a typed reply still answers the first. A Slack app that sets `onAnswers` or `approvalChannel` accepts answers only through its controls; see [Restrict who can invoke the agent](/docs/channels/slack/reference#restrict-who-can-invoke-the-agent).
