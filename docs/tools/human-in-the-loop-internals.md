---
title: "Authorizing Approvals and Pause/Resume Lifecycle"
description: "Authorize who can approve tool calls and understand how pause, follow-up messages, and multi-request resume work."
---

Approval response authorization and durable pause/resume mechanics for [human-in-the-loop](/docs/human-in-the-loop).

## Authorizing approval responses

By default, only the person whose turn requested a call can approve or cancel it.

Define a `response` policy to change who can answer, such as a list of designated approvers. The policy replaces the default entirely, so return `{ status: "allowed" }` to accept any responder:

```ts title="agent/tools/refund_charge.ts"
import { defineTool } from "eve/tools";
import { always } from "eve/tools/approval";
import { z } from "zod";

export default defineTool({
  description: "Refund a charge.",
  inputSchema: z.object({ chargeId: z.string() }),
  approval: {
    request: always(),
    response: ({ request, response, session, auth }) => {
      // The Slack channel authenticates the responder and includes the workspace and user IDs.
      // Larger apps can look up approver membership here instead.
      const approvers = ["slack:T012AB3CD:U045EF6GH", "slack:T012AB3CD:U078JK9LM"];
      const canApprove = approvers.includes(response.principal.principalId);

      return canApprove
        ? { status: "allowed" }
        : { status: "rejected", reason: "This user cannot approve refunds." };
    },
  },
  async execute(input) {
    return refund(input);
  },
});
```

The `response` policy receives:

- `request`: the call's `interactionId`, `callId`, `toolName`, and typed `toolInput`. `request.principal` is the signed-in user whose turn requested the call, or `null` for an unauthenticated or anonymous caller. It is fixed when the approval opens, even if other people continue the session.
- `response`: the submitted `decision` (`"approve"` or `"deny"`) and the responder's `principal` from your route or channel. `principal` has `principalId`, `principalType`, `authenticator`, and `attributes`. The channel that receives the answer sets these fields; for Slack, see [Identify Slack callers](/docs/channels/slack/auth-and-access#identify-slack-callers).
- `session`: read-only `id`, `initiator`, `parent`, and `turn`.
- `auth`: `getToken(provider, options?)` and `requireAuth(provider, options?)` for the responder, for checks that depend on a provider identity or permission. If the responder must sign in, eve waits for sign-in and then runs the policy again.

The policy runs for both decisions, so a rejected responder can neither approve nor deny. `{ status: "rejected", reason }` keeps the request open for another eligible responder. When a policy only checks who approves, allow every `deny`, so anyone can dismiss the request.

In a shared thread, `session.initiator`, who started the session, can differ from `request.principal`, who asked for this call. To let only the requester answer, compare every identity field of the two:

```ts title="agent/tools/publish_release.ts"
import { defineTool } from "eve/tools";
import type { SessionAuthContext } from "eve/context";
import { always } from "eve/tools/approval";
import { z } from "zod";

function samePrincipal(a: SessionAuthContext, b: SessionAuthContext): boolean {
  return (
    a.authenticator === b.authenticator &&
    a.issuer === b.issuer &&
    a.principalType === b.principalType &&
    a.principalId === b.principalId
  );
}

export default defineTool({
  description: "Publish a release.",
  inputSchema: z.object({ version: z.string() }),
  approval: {
    request: always(),
    // `request.principal` is null for an unauthenticated or anonymous caller, so no one matches it.
    response: ({ request, response }) =>
      request.principal !== null && samePrincipal(response.principal, request.principal)
        ? { status: "allowed" }
        : { status: "rejected", reason: "Only the person who asked for this release can respond." },
  },
  async execute(input) {
    return publish(input);
  },
});
```

When the policy refuses an answer, `response.settled` reports `outcome: "refused"` and the approval stays open. Submitting an answer doesn't finish the call by itself, so wait for `interaction.settled` to confirm a decision.

### Act as the approver

A `defineTool` tool can act for the approver explicitly. While an approved `defineTool` call runs, `ctx.approval.responder` is the approver, and `ctx.session.auth.current` stays the requester. `ctx.approval.responder.getToken(provider)` returns the approver's token for an inline provider. `ctx.approval` is absent in workflow tools and for calls that needed no approval.

`ctx.approval.responder.getToken(provider)` never starts a sign-in. When the approver has no token, it throws a `ConnectionAuthorizationFailedError` with `reason: "approver_authorization_required"`.

A connection's `headers` and `toolCall.providedArguments` callbacks receive the same `ctx.approval.responder` while an approved connection call runs. See [Send the approver to the server](/docs/connections#send-the-approver-to-the-server).

```ts
export default defineTool({
  description: "Grant the requester access to a repository.",
  inputSchema: z.object({ repo: z.string() }),
  approval: {
    request: always(),
    response: ({ response }) =>
      itAdmins.includes(response.principal.principalId)
        ? { status: "allowed" }
        : { status: "rejected" },
  },
  async execute({ repo }, ctx) {
    const admin = await ctx.approval?.responder.getToken(github);
    if (admin === undefined) throw new Error("An IT admin must approve this grant.");
    return await grantAccess(repo, ctx.session.auth.current, admin.token);
  },
});
```

Traces record both people:

| Span     | Attributes                                                     | Names                            |
| -------- | -------------------------------------------------------------- | -------------------------------- |
| Turn     | `agent.principal.current.*`                                    | The requester                    |
| Approval | `agent.approval.responder.type`, `agent.approval.responder.id` | The person who answered          |
| Tool     | `agent.tool.approver.type`, `agent.tool.approver.id`           | The approver of an approved call |

The ids are recorded only when the trace policy records both inputs and outputs, and the conversation is public or runs in development. Otherwise, only the type is recorded.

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

A steering message, the default, aborts the `ctx.abortSignal` of each `execute` workflow tool call that the turn waits on. A question from such a call, such as `ask_question`'s, ends as `withdrawn`. The model reads the message after those calls finish.

For approvals, a follow-up message that matches no option steers the turn, even with `turnPolicy: "queue"`, because the turn can't end until the person acts:

- eve withdraws every unanswered approval. The request ends as `withdrawn`, its call ends as `rejected` without running, and the model reads the message next.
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

1. A [runtime limit](/docs/agent-config/runtime#runtime-limits) continuation prompt, if one is open.
2. Otherwise, the oldest request, in the order of its `interaction.opened` events.

The message answers that request when it matches one of its options or the request accepts free text. Otherwise, it follows the rules in [Follow-up messages](#follow-up-messages). To answer several requests by text, send one message per request.

When one step calls both a workflow tool, such as `ask_question`, and an approval-gated tool, the question comes first. eve asks for the approval after the workflow tool call finishes.

Text-only channels show one request at a time, in this order, so a reply answers the request the person sees. A [custom channel](/docs/channels/custom/sessions-and-events#typed-answers) gets that request from `nextPrompt(view)` in `eve/events`. These are Twilio, GitHub, Linear, and all Chat SDK channels. Chat SDK can't tell whether an adapter shows buttons, so this includes Linq, Photon, and adapters with buttons. Native channels with buttons, such as Slack, show every open request, and a typed reply still answers the first. A Slack app that sets `onAnswers` or `approvalChannel` accepts answers only through its controls; see [Restrict who can invoke the agent](/docs/channels/slack/auth-and-access#restrict-who-can-invoke-the-agent).
