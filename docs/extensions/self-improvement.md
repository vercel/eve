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

The host’s specific category takes precedence. Before falling back to text, the extension checks error names, codes, HTTP statuses and explicit diagnostics. If a tool replaces an error, preserve a safe name or use `telemetry.classify`. Never include private details in identifiers.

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

`Report.failureCoverage.learning` counts recurring families, candidate associations, same-input retries, repeated failures, recoveries and blocked calls. A recovery requires the next matching execution to succeed without degradation. Both attempts must have a known duration, the same tool, caller, session, turn and input fingerprint, and must not overlap. Back-to-back executions count; tied end times do not. Ignore blocked repeats. A failed retry followed by success counts as one repeated failure and one recovery. An unrelated success earns no credit. Older versions counted any later success of the same tool. Don't compare those rates directly. Missing learning data does not mean zero failures. If `recovery.available` is false, ignore retry and recovery estimates, including signature-level unrecovered counts.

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

After rejection, a new call with the same JSON input, tool and caller in this turn gets a correction hint instead of running the callback. Matching ignores object key order, not array order. Represent significant order with arrays. The guard remembers at most 32 rejections as keyed fingerprints in session state. Changed inputs, new turns and replay of the original call still run. Anonymous or mixed-caller turns and inputs that cannot be fingerprinted safely skip the guard. It does not stop parallel calls, retry anything, replace authorization or provide idempotency. Do not use it inside a workflow step, convert sign-in or cancellation signals, or use it for mutable state or uncertain writes.

### Test recovery decisions

For inferred associations and later proposals for a tool with a retained checkpoint, supply `verification.recovery` alongside smoke, authentication and `verification.change`. Until the challenge passes, the controller cannot verify the proposal. These proposals always require human review.

The trusted host receives `{ target, baseline, head, previousHeads, previous, preview }` after the normal preview checks pass. `previous`, if present, identifies the last roster by head, digest (`seal`) and size (`count`). Return a `RecoveryPanel` from `@eve/self-improvement/core`:

- `used`: opaque IDs of all development and selection examples.
- `challenge`: fresh `{ id, before }` baseline grades disjoint from `used` and prior challenges. Optionally include `reference` on every row for a preselected, equal-budget alternative. The candidate has to preserve successes of either comparator. Matching a reference win is not a new rescue.
- `regressions`: the complete previous roster for this tool, retaining confirmed improvements even from rejected revisions. Use the stronger grade from the original comparison and the best confirmed result since then.
- `evaluate()`: once the roster digest is saved, grade the exact candidate. Return `{ base, head, results: [{ id, after }] }` with each case exactly once. The host owns durable synthetic fixtures, grades and identities. Never let candidate code choose cases or grade its own work.

Use `solved` for an exact success, `miss` for an unanswered task, `abstain` for a required abstention and `wrong` for an incorrect answer. Require 20 or more fresh cases including an abstention control and five or more fresh `miss` or `wrong` to `solved` gains. Correcting `wrong` to `abstain` also raises the bar for later rounds but earns no rescue credit. Other changes fail. Compare the reported solved and wrong totals too. Passing means improvement, not high accuracy.

The private checkpoint tracks digests, counts and revision IDs across experiments and base changes for the same tool and installation. It expires after `privacy.ledgerDays` without an update. A renamed tool starts a new history. After evaluation starts, the same head cannot draw again. A lost or malformed result earns no wins. Limit development and fresh sets to 10,000 each and all replayed and fresh cases together to 50,000. At capacity the check stops; it never drops old cases to pass. Use synthetic data only and avoid production side effects.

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

To review new exchanges at turn settlement, set `telemetry.transcripts`. It is off by default and independent of traces and weekly friction. It works with `privateTelemetry` without fetching saved chats or changing trace capture.

```ts
telemetry: {
  transcripts: {
    model: "typesafe-ai/jev",
    sampleRate: 0.25,
  },
},
```

Sampling is stable per turn (default 100%). Each sample adds one [decision](/docs/guides/decide) call with a 2.5-second abort signal and no retries. This can add cost and latency. It requests zero retention and no transcripts from AI Gateway. Host routing and instrumentation policies still apply.

The model sees one authenticated user's request and final text reply (6,000 characters each), not tools, reasoning or prior messages. Use `selectRequest({ channel, caller, text })` to strip wrappers or skip by returning `undefined`. Inputs over 32,000 characters before selection, mixed senders, multiple deliveries, attachments, schedules, delegated turns and missing replies are skipped.

Only fixed labels or an unavailable marker remain. Reports count coverage and possible problems, not complaints. Ranking requires three sessions and two callers. Reproduce a problem before proposing changes.

Set `transcripts.includeFollowUps(caller, conversation)` to return `true` only for consenting private users. The same call can use two prior task and response labels for 30 minutes. **Cycle readers** can see recurring suspected corrections and stated limitations by distinct people, not verified product gaps. See [follow-up safeguards](https://github.com/vercel/eve/tree/main/packages/eve-self-improvement#follow-up-review).

On complete windows, `Report.correctionOutcomes` groups corrections by root outcome, and `FindingEvidence.correctionAttribution` links them to revisions, root tools, failures and transcript labels. Cycles rank up to 10 diversified findings, advance on `no-action`, and cool down rejections across bases (2–7d) unless they spike.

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
