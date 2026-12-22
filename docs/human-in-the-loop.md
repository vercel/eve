---
title: "Human-in-the-Loop"
description: "Pause a run for a person — gate a tool on approval or have the agent ask a question — and resume durably when they answer."
---

Human-in-the-loop (HITL) is any point where the agent pauses and waits for a person. Two things cause a pause:

- **Approvals**: a tool's `approval` policy allows, denies, or holds a call for a person to review.
- **Questions**: the agent asks the user a clarifying question or a choice in the middle of a turn.

The turn stays open and the stream reports `turn.paused`. The wait survives process restarts, so it can last seconds or days. When the answer arrives, the run continues where it stopped.

## Approvals

Set `approval` on a [tool](/docs/tools), including a [workflow tool](/docs/tools/workflows), to check each call before it runs. Use the helpers from `eve/tools/approval`:

```ts title="agent/tools/refund_charge.ts"
import { defineTool } from "eve/tools";
import { auto } from "eve/tools/approval";
import { z } from "zod";

export default defineTool({
  description: "Refund a charge.",
  inputSchema: z.object({ tenantId: z.string(), chargeId: z.string(), amount: z.number() }),
  approval: auto(), // or always() / once() / never() / a policy
  async execute(input) {
    return refund(input);
  },
});
```

| Helper      | Behavior                                                                     |
| ----------- | ---------------------------------------------------------------------------- |
| `never()`   | Never require approval (the default when omitted).                           |
| `once()`    | Remember approval for this tool for the rest of the session.                 |
| `always()`  | Require approval before every call.                                          |
| `auto()`    | Ask a decision model whether to run the exact call or require user approval. |
| `steered()` | Ask the caller when other people's messages joined the running turn.         |

Rules:

- A call that waits for approval hasn't started, and a denied call never runs.
- Other calls from the same model response that need no approval run while it waits.
- Omitted `approval` behaves like `never()`, so tool calls run without human approval by default. Require human approval or other safeguards for sensitive, irreversible, regulated, financial, healthcare, employment, housing, legal, safety-impacting, user-impacting, or external side-effecting actions.
- An [agent-wide policy](#gate-every-call-from-one-policy) can add a gate to any call, including one whose tool omits `approval`.
- Approval doesn't make a charge or email happen exactly once. Give non-idempotent side effects their own idempotency keys.
- Approval is consent only. The approved call, its policy recheck, and the rest of the turn run with the requesting user's identity, connections, and credentials, never the approver's. See [Act as the approver](#act-as-the-approver).

### Let a decision model review calls

`auto()` sends each call to an [AI SDK decision model](/docs/guides/decide), which classifies it as `clear` or `caution`. A `clear` call runs. A `caution`, a failed review, or incomplete input requires user approval. The tool name and input go to the decision model's provider.

Omit `model` to use `typesafe-ai/jev`, TypeSafe AI's [Jev decision model](https://vercel.com/i/what-is-jev). As with `decide`, a model string uses Vercel AI Gateway unless the application configures a global AI SDK default provider:

```ts
approval: auto({ model: "typesafe-ai/jev" });
```

Override the classifier text for an application-specific policy:

```ts
approval: auto({
  model: "typesafe-ai/jev",
  instructions: "Review whether this refund needs finance approval.",
  criteria: {
    clear: "The refund can proceed automatically.",
    caution: "A person must review the refund.",
  },
});
```

A dynamic tool rebuilds its policy each time eve evaluates the tool. To keep external data that configures a policy, save it with [`ctx.memo()`](/docs/guides/dynamic-capabilities).

Pass `modelOptions.providerOptions` to configure the decision call, for example to keep it on Gateway providers with zero data retention:

```ts
approval: auto({
  modelOptions: { providerOptions: { gateway: { zeroDataRetention: true } } },
});
```

### Customize the approval prompt

Use the object form of `approval` to replace the default `Approve <tool label>?` text. The `prompt` callback receives the validated `input`, final `toolName`, and `callId`:

```ts title="agent/tools/refund_charge.ts"
import { defineTool } from "eve/tools";
import { always } from "eve/tools/approval";
import { z } from "zod";

export default defineTool({
  description: "Refund a charge.",
  inputSchema: z.object({ chargeId: z.string(), amount: z.number() }),
  approval: {
    request: always(),
    prompt: ({ input }) => `Refund $${input.amount.toFixed(2)} for charge ${input.chargeId}?`,
  },
  async execute(input) {
    return refund(input);
  },
});
```

Channels show this prompt in their approval UI. Slack shows it as the title of one approval card that also lists the tool input, one field per line and shortened to a fixed size, above the **Approve** and **Deny** buttons.

### Expire unanswered interactions

By default an approval, question, budget prompt, or sign-in waits as long as the session lives, and its turn stays paused. Set `limits.interactionTimeoutMs` on the agent so unanswered interactions settle on their own:

```ts title="agent/agent.ts"
import { defineAgent } from "eve";

export default defineAgent({
  model: "anthropic/claude-opus-5.5",
  limits: {
    interactionTimeoutMs: 15 * 60_000,
  },
});
```

Each `interaction.opened` event carries its deadline in `request.expiresAt`, so channels and frontends can show when a prompt will expire. When the deadline passes with no admitted answer, eve emits `interaction.settled` with `outcome: "expired"` and channels mark the request `Expired`:

- **Approvals** deny the call (`TOOL_EXECUTION_DENIED` with `approval.status: "expired"`), withdraw pending responses and responder sign-ins, and continue the turn.
- **Questions** (`ask_question` and `ctx.ask()`) resolve with `{ status: "expired" }` so the tool or model can continue.
- **Budget prompts** settle as `expired` and end the turn instead of staying paused.
- **Sign-ins** settle as `expired` (honoring any earlier provider `signIn.expiresAt`), fail waiting tool calls or end a model sign-in turn without re-prompting in the same turn, and ask again on the next turn.

An answer eve admits before the deadline still wins. Omit `limits.interactionTimeoutMs` or set it to `false` to wait indefinitely.

### Write your own policy

When the decision depends on the input, pass a function. It receives `session`, the same as `ctx.session` in `execute`, plus `{ toolName, toolInput, callId, abortSignal }`. Connection tools also get `toolAnnotations`.

This policy denies cross-tenant calls, then requires approval only above an amount:

```ts
approval: ({ session, toolInput }) => {
  const callerTenant = session.auth.current?.attributes.tenantId;
  if (callerTenant === undefined || callerTenant !== toolInput?.tenantId) {
    return { type: "denied", reason: "Caller cannot access this tenant." };
  }
  return (toolInput?.amount ?? 0) > 1000 ? "user-approval" : "not-applicable";
},
```

The policy returns an `ApprovalStatus`, directly or as a promise:

| Return                        | Result                                     |
| ----------------------------- | ------------------------------------------ |
| `"user-approval"` or `true`   | Pause for a person.                        |
| `"not-applicable"` or `false` | Continue without a prompt.                 |
| `"approved"`                  | Run the call without a person.             |
| `"denied"`                    | Deny the call without a person.            |
| `{ type: "denied", reason }`  | Deny the call and give the model `reason`. |

When you write a policy:

- Pass `abortSignal` to asynchronous work, so the work stops with the turn.
- Check `session.auth.current` for the caller of the current turn, or `session.auth.initiator` for the caller that started the session.
- Handle a `toolInput` of `undefined`.

A denied call never starts, including when the policy denies an approved call on its recheck. Its `call.settled` event has `outcome: "rejected"`, `cause: { policy: "approval" }`, and a `TOOL_EXECUTION_DENIED` output. A tool that runs and throws ends with `outcome: "failed"` instead.

The `call.started` event records what let the call run in `clearedBy`:

| Cleared by                                   | `clearedBy`              |
| -------------------------------------------- | ------------------------ |
| A policy returning `"approved"`              | `{ policy: "approval" }` |
| A remembered `once()` approval               | `{ policy: "approval" }` |
| A person                                     | `{ interactionId }`      |
| Nothing, because the call needed no approval | omitted                  |

The `Approval`, `ApprovalConfiguration`, `ApprovalContext`, `ApprovalPolicy`, and `ApprovalStatus` types are exported from `eve/tools/approval`.

### Gate every call from one policy

Set `approval` in `agent.ts` to apply one policy to every call the model makes: your tools, built-in and extension tools, dynamic and workflow tools, connection tools, and subagents. It's an ordinary approval policy, so the helpers above work:

```ts title="agent/agent.ts"
import { defineAgent } from "eve";

export default defineAgent({
  model: "anthropic/claude-sonnet-4.6",
  approval: ({ toolName, toolAnnotations }) => {
    if (toolName.startsWith("billing__")) return "user-approval";
    if (toolAnnotations?.destructiveHint === true) return "user-approval";
    return undefined; // leave the tool's own decision
  },
});
```

For each call, eve runs this policy and the tool's own `approval` and keeps the stricter result: denied, then user approval, then approved. The agent's policy can add a gate but never remove one, and `undefined` leaves the tool's decision. When both ask, the tool's prompt and response policy apply.

A plain `"user-approval"` from the agent's policy asks on every call, like `always()`, even for a tool whose `once()` a person already approved. To let one approval cover the rest of the session, return `once()`'s status from the agent's policy; it shares the tool's `once()` memory:

```ts
import { once } from "eve/tools/approval";

const askOnce = once();
// ...
approval: (ctx) => (ctx.toolAnnotations?.destructiveHint === true ? askOnce(ctx) : undefined),
```

`auto()` works here too, but it runs a decision model before every call, including reads, and asks a person when the model errors, times out, or the input is over 64 KB. A direct `invokeTool` call it would ask about is rejected. Put cheap rules first and call `auto()` only for the calls that need it.

- Local subagent sessions run under the root agent's policy too. A subagent's own `approval` in its `agent.ts` adds to it and can't loosen it.
- A [remote agent](/docs/guides/remote-agents) runs in its own deployment under that deployment's policy. Your policy gates the call to the remote agent, not the calls it makes.
- A call through `eve__tool` runs the resolved entry's policy, such as `linear__create_issue`'s. An agent-wide `approval` policy gates `eve__search` and `eve__skill` too, so explicitly allow `toolName === "eve__search"` or `toolName === "eve__skill"` in your policy if catalog search and skill loading should run without prompting.
- Not gated: task controls, the built-in `ask_question`, `no_reply`, and `sleep` tools, connection sign-in, and provider-executed tools such as a provider's native web search. Neither is `ctx.agent()` in workflow code, though a local child's own calls are.
- A channel calling `invokeTool` directly gets the same policy: a call it would ask about is rejected with `approval-required`.
- With a policy set, eve evaluates it on every call, so keep it fast and pass `abortSignal` to asynchronous work.

### Remember approval for a tool

`once()` remembers the latest answer to its prompts for the tool's final name, across turns and context clears, until the session ends. A remembered approval covers later calls to that tool, whatever their input.

- A later denial of a `once()` prompt replaces the approval, so the next call asks again.
- When one message answers several of those prompts, a denial among the answers wins.
- A `once()` approval covers later calls, not other approvals already waiting. Each waiting approval needs its own answer.

eve remembers only prompts that `once()`'s own status asked for. It remembers nothing for an `always()` prompt, or for a wrapping policy that calls `once()` but returns a different status. When you wrap `once()`, pass the policy context through and return its status object unchanged.

A remembered approval is consent, not authorization. Authorize the current caller on every call. Use `always()` or an input-dependent policy when different tenants, environments, or other inputs need separate approval decisions.

### Ask the caller when someone else steers the turn

`steered()` asks the turn's caller before a call starts while `ctx.session.auth.steeredBy` is set. Otherwise it returns `undefined`, which leaves the decision to the tool's and agent's other policies.

Use it on a tool or connection that authorizes from `ctx.session.auth.current` while using a shared credential, because eve cannot detect that check. Use it as the agent's `approval` in `agent.ts` to ask before every call made while steered. See [A turn runs as one principal](/docs/concepts/security-model#a-turn-runs-as-one-principal) for the identity hold.

- When `steered()` triggers an approval—whether as the agent's `approval`, a tool's `approval.request`, or inside a wrapper—only the turn's caller can approve while `steeredBy` is set, even if the tool defines a custom `approval.response` policy.
- Only an accepted approval from the caller clears `steeredBy`. One approval covers later calls until someone else's message joins again.
- When the turn has no signed-in caller (`principalType` is not `"user"`), `steered()` denies the call instead of asking.
- An approval pauses the turn on the caller, so other people's messages wait until the caller answers. The identity hold alone never pauses a turn.

[Authorizing Approval Responses and Schedule-Dispatched Turns](./_parts/human-in-the-loop/authorizing-responses.md "eve:include")

## Questions

The opt-in `ask_question` tool lets the model pause and ask the user one question instead of guessing. Add it with `eve add tool/ask_question`, which creates this file:

```ts title="agent/tools/ask_question.ts"
import { askQuestion } from "eve/tools/ask_question";

export default askQuestion;
```

The model calls `ask_question` with `{ question, options? }`:

- `question`: the question for the user, with the context needed to answer it.
- `options`: two or three mutually exclusive choices, each with a `label` and a one-sentence `description`. Channels show these as buttons or a select menu. Omit `options` for an open-ended question.

The user can always type their own answer, so the model never needs an "Other" option. The tool returns:

| Result                           | When                                                      |
| -------------------------------- | --------------------------------------------------------- |
| `{ status: "answered", answer }` | The user picked an option (its label) or typed an answer. |
| `{ interrupted: true }`          | A new message arrived that didn't answer the question.    |
| `{ status: "unavailable" }`      | The session can't request input.                          |

Without any asking tool, the model asks in its reply text, and the user's next message carries the answer.

`ask_question` is an ordinary [workflow tool](/docs/tools/workflows) built on `ctx.ask()`. Write your own with `ctx.ask()` when you need a different schema or want to act on the answer in the same call.

An answered `ctx.ask()` returns `responder`, when available: the signed-in responder's `id`, `type`, and optional `issuer`, without channel attributes. Use `responder`, not `ctx.session.auth.current`, to identify who answered.

## Answering from a client or channel

Every [channel](/docs/channels) turns requests into native UI and sends the user's choice back as the answer. Slack, for example, shows approvals as buttons and questions as select menus.

In your own frontend, use `openInteractions(view)` and `respond([{ interactionId, optionId }])` on the same session. A request stays `open` until its `interaction.settled` event, and you can answer while other work runs. See [Building a frontend](/docs/guides/frontend#human-in-the-loop-prompts).

[How Pause and Resume Works](./_parts/human-in-the-loop/pause-and-resume.md "eve:include")

## What to read next

- [Tools](/docs/tools): define the typed actions an approval gates
- [Built-in tools](/docs/concepts/built-in-tools): the default tools and opt-in tools such as `ask_question`
- [Sessions, runs & streaming](/docs/concepts/sessions-runs-and-streaming): the event and resume contract behind the pause
- [Building a frontend](/docs/guides/frontend): render and answer requests from your own UI
- [Multi-tenant approvals](/docs/patterns/multi-tenant-approvals): resolve per-tenant approval policy for authored and connection tools
