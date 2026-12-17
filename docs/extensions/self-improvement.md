---
title: "Self-Improvement"
description: "Analyze recent runs on request, propose tested improvements, and report decisions with @eve/self-improvement."
---

`@eve/self-improvement` is an optional extension for eve agents on Vercel. It
uses minimized Agent Runs telemetry and tool outcomes to find reproducible
problems, create tested GitHub PRs, and continue existing experiments. A quiet
window produces `no-findings` or `insufficient-evidence`, without an arbitrary PR.

The coordinator, analyst, and maintainer run through Vercel Workflow and Sandbox.
Private Vercel Blob stores observations, the experiment ledger, and recovery
state. The agent's chat model remains separate from its analyst and maintainer
models. Installing the package starts no job, and the extension has no built-in
schedule: after deploying, ask the agent for a first run.

## Install and mount

Install it alongside eve:

```sh
pnpm add @eve/self-improvement
```

Add one mount and a telemetry policy:

```ts title="agent/extensions/self-improvement.ts"
import selfImprovement from "@eve/self-improvement";

export default selfImprovement({
  instance: "support",
  project: {
    teamId: "team_YOUR_TEAM_ID",
    projectId: "prj_YOUR_PROJECT_ID",
    productionUrl: "https://your-agent.example.com",
  },
  repository: { owner: "your-org", name: "your-agent", branch: "main" },
  owner: { authenticator: "your-authenticator", principalId: "your-owner-id" },
  models: {
    analyst: "openai/gpt-6.1-sol-fast",
    maintainer: "openai/gpt-6.1-sol",
  },
});
```

```ts title="agent/instrumentation/otel.ts"
export { privateTelemetry as default } from "@eve/self-improvement/telemetry";
```

Merge the telemetry policy with existing host instrumentation when present.
The extension reads Agent Runs metadata and stores pseudonymized outcomes;
it does not fetch conversation transcripts or raw tool arguments. Pass optional `telemetry.classify(call)` to add short,
content-free attributes to each tool observation, such as a subcommand or an
error category, and to mark calls whose result reports a failure. The host
can inspect the error code locally. The extension masks unrecognized codes
copied from provider results before storing the observation. A non-zero
`exitCode` counts as a failure, and delegated subagent calls are observed too. Before choosing `no-action`,
the analyst checks for gaps in evidence collection. A reproducible gap can
trigger a tested draft PR without a separate request. Set `telemetry.traces`
to read recent Agent Runs traces and keep only content-free aggregates such as
statuses, error codes, finish reasons, step counts and token usage. Pass optional
`signals(window)` to rank host findings such as thumbs-down feedback or eval drops.

## Diagnose unclassified tool failures

`Report.failureCoverage` counts failed or degraded tool executions, including retries, and how many lack a specific category or error code. A generic `CALL_FAILED` or `ACTION_RESULT_FAILED` code alone does not explain a failure. A blocked repeat still appears in the session as a failed call but does not count as another execution.

The extension checks known error names, codes, HTTP status fields, and explicit diagnostics before it falls back to error text. It keeps the host's specific category. If a tool replaces an error before returning it, preserve a safe error name or classify the result in `telemetry.classify`. Don't put private details in identifiers. The extension cannot recover information that the tool discarded.

Use `toolFailureCategory` from `@eve/self-improvement/telemetry` in a tool adapter to label a known failure **before** replacing its message. Pass the tool name and the original `error` or failed `output`. The helper returns a built-in category or `undefined`; it does not decide whether the call failed, run the host classifier, or store anything. For example, a tracing adapter can use the same categories as the observation hook:

```ts
import { toolFailureCategory } from "@eve/self-improvement/telemetry";

function failureLabel(error: Error) {
  return toolFailureCategory({ name: "git__gh", error }) ?? "other";
}
```

`failureCoverage.comparison` compares the result with the previous message-based rules on the same calls. `compared` excludes older observations without a comparison. `resolved` counts newly identified causes, `changed` counts different labels, `lost` counts withdrawn labels, and `unresolved` counts calls that neither version could explain. Remaining calls kept their classification. These counts measure attribution, not accuracy or task success.

### Investigate a recurring failure

A complete cycle without write gaps groups failures by tool and available operation fields. It distinguishes returned machine codes (`code` or `error.code`) using a keyed fingerprint, not the code text. Without one it groups by signature, error shape, status and exit details. A family needs at least five unexplained calls from at least two root sessions. If at least a quarter of the tool's failures lack a cause, the cycle can rank one such `classification` finding after corrections and friction. Other families remain eligible after the selected family has been investigated on the same base.

A recurring code can suggest a cause when some results include an explicit HTTP status and others omit it. The extension compares the previous complete window (at least three supporting roots) with at least two new supporting roots in the current window. Disagreement prevents a proposal. A hash, a log line or repeated attempts by one session cannot establish a cause. The analyst and maintainer receive a `failureCase` with counts and, for machine codes, synthetic example and control inputs. They must reproduce the distinction from the tool's contract. A candidate never changes the live classification or authorizes a retry. A proposal based on such an association requires human review and cannot auto-merge or deploy through the controller, even in `ship` mode.

`Report.failureCoverage.learning` counts recurring families, candidate associations, same-input retries, repeated failures, recoveries and blocked calls. A recovery requires the next matching execution to succeed without degradation. Both attempts must have a known duration, the same tool, caller, session, turn and input fingerprint, and must not overlap. A failed retry followed by success counts as one repeated failure and one recovery. An unrelated success earns no credit. Older versions counted any later success of the same tool. Don't compare those rates directly. Missing learning data does not mean zero failures. If `recovery.available` is false, ignore retry and recovery estimates, including signature-level unrecovered counts.

### Prevent repeated invalid input

Use `toolFailure` from `@eve/self-improvement/telemetry` to throw a fixed, model-visible explanation at the source. The failure kind supplies a stage and recovery guidance without copying provider text. For example, `lease_timeout` means execution never started. `outcome_unknown` means an effect might have occurred and the agent should check before trying again. It stays unclassified.

For ordinary tools, call `guardToolInput` **after** authorization. Throw `toolFailure("invalid_input")` only for a deterministic validation error before any side effect. Pass every input that affects validation. This example assumes the tool has already checked access:

```ts
import type { ToolContext } from "eve/tools";
import { guardToolInput, toolFailure } from "@eve/self-improvement/telemetry";

function validateRange(ctx: ToolContext, input: { start: number; end: number }) {
  return guardToolInput(ctx, input, async () => {
    if (input.start > input.end) throw toolFailure("invalid_input");
    return input;
  });
}
```

A new call with the same JSON input, tool and authenticated caller in this turn receives a correction hint instead of running the callback again. The guard remembers at most 32 rejections as keyed fingerprints in session state. Changed inputs, new turns and replay of the original call still run. Anonymous or mixed-caller turns and inputs that cannot be fingerprinted safely skip the guard. It does not stop parallel calls, retry anything, replace authorization or provide idempotency. Do not use it inside a workflow step, convert sign-in or cancellation signals, or use it for mutable state or uncertain writes.

### Test recovery decisions

For proposals based on an inferred association, supply `verification.recovery` alongside `verification.change`. Without an independent challenge the proposal cannot reach verified status. Other proposals keep their existing checks. This gate does not enable automatic release.

The trusted host receives `{ baseline, head, previousHeads, preview }` after normal preview checks pass. Return a `RecoveryPanel` from `@eve/self-improvement/core`:

- `used`: opaque IDs of all examples used for development or selection.
- `challenge`: fresh `{ id, before }` cases scored on the baseline, disjoint from `used` and prior challenges.
- `regressions`: all prior challenge cases in this experiment, carrying forward every confirmed win as `solved`, even from a rejected revision. Keep the earlier requirement for every other case.
- `evaluate()`: after the controller records the roster commitment, grade the exact candidate and return `{ base, head, results: [{ id, after }] }`. Include every challenge and regression case exactly once. The host owns independent fixtures, grades and durable case identity. Never let the proposed code choose or grade cases.

Use `solved` for an exact task success, `miss` for an unanswered task, `abstain` for a correct refusal to guess, and `wrong` for an incorrect answer. At least 20 fresh cases must include a required abstention. At least five fresh misses or errors must become successes. No other outcome may change. Old wins never count as new gains. Use at most 10,000 development IDs and 10,000 combined challenge and regression cases. The thresholds are checks, not statistical guarantees.

The controller retains a digest of IDs and required outcomes plus the check result, not fixtures or per-case grades. After evaluation starts the same head cannot draw another panel, including after an interruption. A new head must replay prior cases and face fresh ones. An interrupted or malformed evaluation cannot establish new wins. Use only synthetic fixtures and no production side effects. A new ID for the same example is not independent evidence.

## Find shared chat problems

A reply can be wrong even when every tool succeeds. To count problems across
people, add `telemetry.friction` to the mount. It's off by default. Supply two
policies based on verified identity: `include` for participants who opted in
and `authorize` for people who may read the report. For example, if your
authenticator sets these attributes:

```ts title="agent/extensions/self-improvement.ts"
export default selfImprovement({
  // ...
  telemetry: {
    friction: {
      include: (caller) => caller.attributes.frictionOptIn === "yes",
      authorize: (caller) => caller.attributes.frictionReviewer === "yes",
    },
  },
});
```

In a private conversation, ask for the weekly top three chat problems
(`self-improvement__status` with `friction: true`). You need both normal
status access and `friction.authorize` approval. The report covers the
previous Monday through Sunday in UTC. Each account counts once per issue,
even across sessions. Percentages use all measured accounts that week.

The extension checks short final replies locally, for example when the agent
asks for a direct message in an existing direct conversation. It also accepts
fixed categories for explicit corrections. The report separates feedback
without a matching answer and possible patterns such as repeated requests
after handoffs. These are leads, not proof of a cause. The report contains
no chat text, account identifiers, or links to conversations.

The report requires activity on all seven days and at least 20 measured
accounts. It omits categories with fewer than five people on either side.
Ordinary cycles don't see the counts unless you explicitly list issue codes
in `friction.shareWithCycles`. Check who can read cycle results before
enabling that option. See the [package README](https://github.com/vercel/eve/tree/main/packages/eve-self-improvement#weekly-chat-friction)
for eligibility, retention, and coverage limits.

## Learn from completed conversations

Set `telemetry.transcripts` on the host to review new exchanges as turns finish. This is independent of `telemetry.traces` and `telemetry.friction`: it works with `privateTelemetry`, never fetches saved chats or changes trace capture, and does not inherit `friction.include` or `friction.shareWithCycles`. It is off by default.

```ts
telemetry: {
  transcripts: {
    model: "typesafe-ai/jev",
    sampleRate: 0.25,
  },
},
```

Each sampled exchange adds one [decision model](/docs/guides/decide) call at turn settlement. It can add cost and latency. The extension passes a 2.5-second abort signal, disables retries and requests zero data retention and no transcripts from AI Gateway. The host's model routing and instrumentation policies still apply. Sampling is stable per turn and defaults to all eligible exchanges.

The model sees one authenticated user's text request and the final text reply, each at most 6,000 characters. The extension skips mixed senders, multiple deliveries, attachments, schedules, delegated turns and missing replies. It does not include tool calls, reasoning or prior messages. Channel text can contain a wrapper. Use `selectRequest({ channel, caller, text })` to strip it or return `undefined` to skip a channel or sender. The hook ignores inputs over 32,000 characters before selection.

The private observation keeps only the selected label or an unavailable marker, not the exchange. Each cycle reports review coverage and counts a pattern once per session. It takes at least three sessions and two distinct callers to rank a `friction` finding. These are possible problems, not explicit feedback: missed intent, ignored constraints, redundant questions, unfulfilled actions or excessive detail. The analyst must reproduce a problem before proposing a change.

## Choose who can run it

By default, the configured `owner` can invoke `self-improvement__cycle` ad-hoc
in a private direct conversation or from a personal schedule. To let other people run it, replace `owner` with
an `authorize` callback. It receives the operation (`cycle`, `status`, or
`doctor`), the verified session `auth`, the conversation, and the schedule that
started the session, if any:

```ts title="agent/extensions/self-improvement.ts"
export default selfImprovement({
  // ...
  authorize: ({ auth }) => auth.current?.principalType === "user",
});
```

Decide from the verified identity, never from message text. An authorized
cycle can run in a shared thread and reports back there. While another
participant's message is steering the caller's turn, the tools refuse without
asking `authorize`. The caller picks the
evidence window with `hours` (default 24, at most 168 hours or the observation
retention). The work always uses the configured service credentials, not the
caller's. Delegated sessions continue only for the person who started the
cycle.

## Connect services

Connect a **private Blob store** to the host project. It uses `BLOB_STORE_ID`
with project OIDC, or `BLOB_READ_WRITE_TOKEN`. The default setup needs no
Postgres service or driver. Postgres requires explicit `database` or `databaseUrl`;
environment variables never switch the backend.

Configure these additional secrets in the host environment:

| Variable                            | Access                                                                                                       |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `EVE_SELF_IMPROVEMENT_HMAC_SECRET`  | Optional. At least 32 random characters for pseudonymizing identifiers; otherwise the store generates a key  |
| `EVE_SELF_IMPROVEMENT_GITHUB_TOKEN` | Repository read, contents/PR write, reviews/checks read, and normal merge authority when shipping is enabled |
| `EVE_SELF_IMPROVEMENT_VERCEL_TOKEN` | The configured team's Agent Runs, Sandbox, and deployment access                                             |

Trusted credential resolvers can supply short-lived tokens. Keep credentials
outside prompts and candidate processes. Repository signing, SSO, branch
protections, and required reviews still apply.

Proposal mode is the default. The maintainer edits code in a hosted sandbox and
publishes through the server's constrained signed-PR tool. Independent candidate
verification uses a fresh sandbox and the pinned package manager.

## Send reports to Slack

Configure `report` on the mount with a trusted callback that sends through the
host agent's bot. It receives the date, decision, findings, PR/release links,
checks, and next-action reason. It runs for PR updates and no-change decisions.
Having a Slack channel installed does not configure this callback automatically.

Bind the authorized bot and recipient server-side. Use the supplied report `id`
as a stable delivery key, reconcile uncertain sends, and return a confirmed
`{ status: "sent" | "already-sent", id, url }` receipt. The callback owns message
formatting. Types are available from `@eve/self-improvement/core`.

## Run it the first time

Deploy with [eve CLI](/docs/guides/deployment/vercel). As an authorized caller,
ask the agent to call `self-improvement__doctor` with `checkout: true`, then ask
for a first run, such as "run self-improvement for the last 24 hours". Inspect
`self-improvement__status` for findings, PRs, exact heads, checks, and next actions.
`last completed cycle` stays pending until a cycle runs, then reports how
long ago the last one completed.

There is no built-in schedule. After an ad-hoc run, the agent asks whether you
want recurring runs and, in a chat channel such as Slack, where results should
go. Choose a cadence that fits your traffic; the schedule is yours, created with
the host agent's scheduling tools, and runs with your authorization. Under the
default `owner` policy, the schedule must run privately; channel delivery comes
from the `report` callback.

## Enable automatic shipping

Set `policy.mode` to `"ship"` only after configuring the repository's required
checks, authenticated smoke test, changed-behavior proof, runtime inspection,
publisher verification, report callback, and trusted `release.deploy` service.
The release service runs eve CLI outside candidate/build sandboxes. The
controller verifies the deployed identity and preserves the known-good release
for rollback.

> ⚠️ **Release monitoring and rollback run only when a cycle runs.** Keep a
> recurring schedule while shipping is enabled. In ship mode, `doctor` fails
> `last completed cycle` when no cycle completed in the last 48 hours.

See the [package README](https://github.com/vercel/eve/tree/main/packages/eve-self-improvement)
for callback contracts, retention settings, optional Postgres compatibility,
verification commands, and release recovery requirements.
