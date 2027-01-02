# @eve/self-improvement

**Turn one user's workaround into a fix for everyone.**

Your agent can pull a week of sales in seconds, but a full month times out. So your users run several smaller reports and stitch them together by hand.

`@eve/self-improvement` turns recurring production failures into tested pull requests. For that monthly report, your agent could propose fetching orders in smaller batches and combining them automatically. Ship the fix once, and everyone gets the whole month in one answer. No model retraining required.

## How it works

[Start a run](#run-it) on demand or set your own schedule. By default, you decide what ships.

1. **Find the pattern.** An analyst agent looks for repeated tool failures, slow responses and user corrections. Without enough evidence, it stops there.
2. **Test a fix.** A coding agent reproduces the problem in Vercel Sandbox, edits your agent's code and runs tests. You review the proposed change in a draft pull request.
3. **Build on what works.** Each new run can learn from how people use the updated agent. With [recovery checks](#verify-candidates-and-enable-shipping) configured, fixes must solve new cases without losing earlier wins. Fixing monthly reports shouldn't break weekly ones.

## Install

The consumer installs one compiled package and adds two small files: the extension mount and the telemetry policy below. Tests, development tools and the development lockfile stay in this package's source repository; they are not installed as part of the extension. Runtime dependencies are `@vercel/sandbox`, `@vercel/oidc` and `zod`; the host supplies eve. The Blob adapter is compiled into the package. Postgres compatibility is an optional adapter: install `pg` only when selecting it.

The host supplies eve 1.1.0 or newer. Use the package manager for your agent:

```sh
pnpm add @eve/self-improvement
```

The published package contains compiled contributions and declarations. Its build
records the exact authoring eve version; the host must support that version and
distribution contract. Package releases follow the eve repository release process.

Mount it once:

```ts
// agent/extensions/self-improvement.ts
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

The two model IDs illustrate separate roles; choose them using your own capability/latency evaluations. For custom eve model handles, use `{ model: handle, modelContextWindowTokens: <actual context window> }`; this also supports `mockModel` in isolated fixtures. Your chat model remains the host's choice. A monorepo can set `repository.directory` to the application path. Keep `instance` and the mount name stable; they identify private state.

### Connect the required services

Execution uses Vercel Workflow and Sandbox; telemetry comes from Vercel Agent Runs and model routing uses AI Gateway. Source changes and PRs use GitHub, and private evidence/state defaults to Vercel Blob. This release implements GitHub's source/review/check APIs; another forge needs an adapter.

Connect a **private Vercel Blob store** to the host project. The SDK uses `BLOB_STORE_ID` with project OIDC, or `BLOB_READ_WRITE_TOKEN`. All reads bypass the CDN cache; conditional writes protect the lease and atomically save the active experiment with its history. No database setup is needed. Installing the package does not provision services.

Postgres remains optional. Install `pg@^8.23.1` when selecting either Postgres backend. To reuse the first-party **Vercel Postgres alpha**, add `database: "vercel-postgres"` to the mount and use the project's `PGHOST` / `PGPORT` / `PGUSER` / `PGDATABASE` settings. Connections use verified TLS and a fresh project-scoped Vercel OIDC password callback, with rotating connections. No Marketplace database or stored database password is needed for that path. Load the project environment for local checks; this package has no hardcoded demo database host.

For other PostgreSQL deployments, select `database: "postgres"` and provide `EVE_SELF_IMPROVEMENT_DATABASE_URL`, or supply `databaseUrl` explicitly. No environment variable selects a backend; unrelated `POSTGRES_URL` and `DATABASE_URL` settings are ignored. Existing explicit Postgres settings preserve their history. Switching backends starts a separate ledger; there is no automatic data migration or fallback on errors.

Configure secrets on the host, never in prompts or committed files:

| Variable                                                   | Purpose                                                                              |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `BLOB_STORE_ID` + project OIDC, or `BLOB_READ_WRITE_TOKEN` | Access to a private Blob store (default backend)                                     |
| `PG*` settings or a Postgres URL                           | Only for the optional Postgres backend; permission to create `eve_evolution_records` |
| `EVE_SELF_IMPROVEMENT_HMAC_SECRET`                         | Optional key for identifier/argument pseudonyms; the store generates one otherwise   |
| `EVE_SELF_IMPROVEMENT_GITHUB_TOKEN`                        | Repository read, contents/PR write, reviews/checks read and normal merge authority   |
| `EVE_SELF_IMPROVEMENT_VERCEL_TOKEN`                        | Configured Vercel team's Agent Runs, Sandbox and deployment/rollback access          |

Without `EVE_SELF_IMPROVEMENT_HMAC_SECRET` or `privacy.hmacSecret`, the private store generates a random 32-byte pseudonymization key on first use and keeps it alongside the ledger (`secret.json` in Blob, a non-expiring `privacy:secret` record in Postgres). Supply your own key when store readers should not be able to test guesses against pseudonyms; deleting the stored key rotates pseudonyms. For short-lived credentials, supply `credentials.github` / `credentials.vercel` callbacks instead. `databaseUrl` and `privacy.hmacSecret` also accept trusted resolvers. Prefer a repository-scoped installation identity. Git/Vercel SSO, organization restrictions, publisher onboarding and branch policies still apply.

For minimized OTel export, add or merge this policy into the host's existing instrumentation:

```ts
// agent/instrumentation/otel.ts
export { privateTelemetry as default } from "@eve/self-improvement/telemetry";
```

Instrumentation belongs to the host because eve extension roots cannot declare it. eve exports Agent Runs in hosted preview/production by default; do not disable that destination. By default the extension reads Agent Runs **metadata** only, never traces, titles, prompts or raw arguments; `telemetry.traces` (below) opts in to content-free trace aggregates. Its hooks add pseudonymized tool/turn outcomes, measured latency and explicit feedback. Default retention is 7 days for observations and 90 for experiment/report history; `privacy.retentionDays` / `ledgerDays` configure it. Truncated local telemetry is excluded from ranking without suppressing complete, independent Agent Runs findings. Expired evidence is excluded immediately and physically deleted by an hourly purge during telemetry writes and at cycle start; Blob TTL adds a cleanup backstop. Each observation keeps its original expiry across retries and retention-setting changes. The active recovery record remains until reconciled. Existing recovery PRs must match the exact signed reverse tree, parent, operation identity and target branch before adoption.

### What each observation keeps

Every tool call in the main session and in delegated subagent sessions records its tool name, outcome, duration, an HMAC fingerprint of its input, and pseudonymous session, turn, caller and (for subagents) parent and root sessions. A failed call keeps its error class and code, never the message. Unrecognized codes mirrored from structured results are masked rather than treated as known causes. A numeric `exitCode` and a short `status` in the output are kept as attributes, and a non-zero `exitCode` marks the call `degraded`: it returned normally but reports a failure, so it counts toward failure findings and is written immediately. A failed or degraded call also gets content-free failure attributes by default: an `errorCategory` (such as `rate_limit`, `auth`, `permission`, `not_found`, `conflict`, `invalid_request`, `timeout`, `network`, `unavailable`, or a shell exit class like `command_not_found`), an `httpStatus` when the error names one, an `errorShape` hash of the normalized first error line when no category matches, and a `failure` signature such as `gh run view:not_found` that ties the category to the command. A host `errorCategory` other than `other` takes precedence, and the shape hash is keyed with the pseudonymization key. Failed calls use recognized error names, codes, HTTP statuses and tool diagnostics. Generic wrappers such as `CALL_FAILED` do not count as causes. The analyst sees common unknown shapes, not the underlying messages.

Use `toolFailureCategory({ name, error, output })` from `@eve/self-improvement/telemetry` to apply the default rules in tracing adapters before replacing a diagnostic. Supply the original error or failed output. The helper returns a built-in category or `undefined`, never the source message.

`Report.failureCoverage` counts failures and unknown causes. Its optional `comparison` compares the same calls with the previous message-based rules. A `classification` finding identifies a recurring diagnostic within one tool, not a claim that the tool is broken. A private, keyed fingerprint of a returned machine code can link failures across two windows. The analyst can receive a possible category and synthetic probes. These associations never change live labels or decide whether a tool runs. A recovery requires a successful next attempt with the same input, caller, session, turn and tool. Input fingerprints ignore object key order but preserve array order. Oversized or unsupported inputs do not receive retry credit. Tools can opt into `toolFailure` and `guardToolInput` from `@eve/self-improvement/telemetry` for fixed recovery guidance and deterministic input rejection. See [Diagnose unclassified tool failures](https://eve.dev/docs/extensions/self-improvement#diagnose-unclassified-tool-failures) for thresholds and counts.

The coordinator, analyst and maintainer exclude their own calls from analysis. Observations that cannot be written leave a `gap` record with their count, and reports then call counts lower bounds.

Add host-specific attributes with `telemetry.classify`. It runs synchronously for each settled tool call with the tool name, outcome, input, output, error class, code and message (never stored), and whether the call was delegated. Return short, content-free values only: subcommands, capability or service identifiers, status enums, error categories and counts. Never return prompts, arguments, outputs, paths, messages or personal data. Keys must match `[A-Za-z][A-Za-z0-9_.-]{0,39}`; at most 16 attributes are kept, strings are cut to 100 characters, and non-scalar values are dropped. Return `degraded` to override the default exit-code rule.

```ts
telemetry: {
  classify: ({ name, output }) => {
    if (name !== "deploy") return undefined;
    const result = output as { ok?: boolean; code?: "quota" | "timeout" | "invalid" } | undefined;
    return { attributes: { code: result?.code ?? "none" }, degraded: result?.ok === false };
  },
},
```

### Weekly chat friction

Set `telemetry.friction` on the mount to measure common problems even on successful turns. Omit it to disable collection and reporting. No transcript backfill or model call runs. Keep each instance and its store scoped to one population.

```ts
telemetry: {
  friction: {
    include: (caller) => caller.attributes.frictionOptIn === "yes",
    authorize: (caller) => caller.attributes.frictionReviewer === "yes",
    fileTool: "send_file",
  },
},
```

Use attributes assigned by your authenticator. `include(caller, conversation)` must synchronously confirm consent before analysis. The extension checks completed production root turns from one authenticated user in private direct spaces or private HTTP sessions without a space. It skips child sessions, schedules, mixed authors, and unknown audiences. Map linked accounts to the same authenticator, issuer, and user ID before admission. The report measures accounts with eligible short text replies or categorized feedback, not delivery receipts or all active users.

- The built-in English checks look for a request to move to a DM in a direct conversation and a false attachment claim. The second requires one completed call to `fileTool` with `success: false`. Only set this option for a tool where that result means delivery definitely failed. Missing receipts and retries don't qualify.
- `classify({ reply, direct })` can return an additional `issue` or `pattern` locally. Only a single uninterrupted, inline text reply of at most 4,096 characters reaches this callback. Never log, persist, or forward that text. Use synchronous, bounded code and abstain when unsure. No message history, tool arguments, or reasoning goes to the callback.
- `self-improvement__feedback` accepts optional `issue` and `repair` (symptom and stage) fields for explicit corrections and failures with confidence at least 0.8. A report without a matching answer counts separately in `unlinked`, not against an invented previous answer. `discovery` groups symptom and stage pairs, such as `repeat_request:handoff`. Don't infer a problem from silence. `FrictionIssue`, `FrictionPattern`, `FrictionOptions`, and `FrictionReport` are available from `@eve/self-improvement/core`.

Ask for `self-improvement__status` with `friction: true` in a private conversation. It requires both status permission and `friction.authorize(caller)`. The only window is the last completed UTC calendar week starting Monday. Each list returns up to three categories by distinct people, then code. A person counts once per category and may appear in several. Percentages use all measured people. Below 20 participants the result is `withheld`. Categories require at least five people with and five without the signal. `unavailable` includes the first five minutes of Monday, missing days, recorded write gaps, failed reads, and more than 50,000 membership and coverage markers. These checks don't prove full coverage: undetected outages and unsupported phrasing can undercount. A missing category does not mean no one had the problem.

The private store keeps separate weekly HMAC membership keys per category, including the denominator, with no turn or session references. These keys are pseudonymous, not anonymous. They expire two weeks after the start of the measured week (Blob TTL rounds up with a one-day buffer). This fixed lifetime is separate from observation retention. Keep the HMAC secret stable throughout a week. The first successful read seals the aggregate, including withheld results, for `privacy.ledgerDays`. No custom date ranges or person filters are available.

By default the digest stays out of cycle results. `shareWithCycles: ["redundant_dm_redirect"]` explicitly allows this issue's count and cohort size, if in the top three, into normal ranking as a correction signal. **Cycle readers, delegated agents, report recipients, and proposals can then see the shared finding**, independently of private digest access. Its summary names the week, not the rolling cycle window. Unlinked reports and discovery patterns never enter ranking. Verify a signal with synthetic examples before changing behavior.

### Trace aggregates

Set `telemetry: { traces: { maxRuns: 200, concurrency: 6 } }` to read the Agent Runs trace of up to `maxRuns` of the newest runs in each window with the configured Vercel credential. The token needs Agent Runs observability read access to the project. Each trace is reduced as it arrives to content-free aggregates: run status, trigger, model, framework version and commit; turn status, error code, duration, step count, finish reasons, caller type and session-limit stops; per-tool call statuses, error codes, durations, maximum calls per turn, turns with 8+ calls of one tool and subagent dispatches; decision outcomes by purpose; and token usage, cache hit ratio and cost per turn. Messages, reasoning, tool inputs and outputs, error messages and principal IDs are discarded and never stored. The aggregates become findings (tool failures, tool-call bursts, failed turns by error code, output-length stops, session-limit stops, failed decisions), travel with the experiment as `traces`, and appear as the `Agent Runs traces` check in reports and `doctor`, with how many traces were read, unavailable or failed.

Each selected finding stores a pseudonymous roll-up with the experiment: outcomes, error codes, attribute values with their failure counts, session and caller concentration, how the affected turns ended, failures recovered later in the same turn (separating exact same-input retries from adjusted-input self-healing and next-turn human recoveries), same-input retries, revisions, latency, explicit feedback and the prior window. It keeps no individual calls or timestamps; Agent Runs remains the durable record of each run. The analyst also receives an overview of every tool, cross-tool failure themes, turn outcomes, declined calls and Agent Runs statuses.

If missing evidence prevents diagnosis, the analyst can target the collection gap itself. For example, the maintainer can use `telemetry.classify` to distinguish failures previously grouped as `other`, test the distinction with synthetic inputs and open a draft PR in the configured repository without asking again. Each cycle ranks a diversified queue of up to 10 findings across categories—prioritizing distinct callers affected within each category and splitting recurring named tool failure signatures (`>= 3` calls across `>= 2` principals) into their own issues. When the analyst closes a candidate with `{"findingId": "...", "decision": "no-action", "reason": "..."}`, the controller records the rejected investigation in durable per-finding memory (`investigation:<findingId>`) and advances to the next queued finding in the same cycle rather than stopping after the first rejection. Rejected findings enter a cooldown across advancing base commits (2, 4, then 7 days for consecutive rejections) and reopen early only if the rate rises by at least 50% with at least 3 more events.

### Learn from completed conversations

Set `telemetry.transcripts` on the host to review new exchanges as turns finish. This is independent of `telemetry.traces`: it works with `privateTelemetry` and never fetches saved chats or changes trace capture. It is off by default.

```ts
telemetry: {
  transcripts: {
    model: "typesafe-ai/jev",
    sampleRate: 0.25,
  },
},
```

Each sampled exchange adds one [decision model](https://eve.dev/docs/guides/decide) call at turn settlement. It can add cost and latency. The extension passes a 2.5-second abort signal, disables retries and requests zero data retention and no transcripts from AI Gateway. The host's model routing and instrumentation policies still apply. Sampling is stable per turn and defaults to all eligible exchanges.

The model sees one authenticated user's text request and the final text reply, each at most 6,000 characters. The extension skips mixed senders, multiple deliveries, attachments, schedules, delegated turns and missing replies. It does not include tool calls, reasoning or prior messages. Channel text can contain a wrapper. Use `selectRequest({ channel, caller, text })` to strip it or return `undefined` to skip a channel or sender. The hook ignores inputs over 32,000 characters before selection.

The private observation keeps only the selected label or an unavailable marker, not the exchange. Each cycle reports review coverage and counts a pattern once per session. It takes at least three sessions and two distinct callers to rank a `friction` finding. These are possible problems, not explicit feedback: missed intent, ignored constraints, redundant questions, unfulfilled actions or excessive detail. The analyst must reproduce a problem before proposing a change.

### Follow-up review

To distinguish a second request from an approval, set `telemetry.transcripts.includeFollowUps` to a synchronous `(caller, conversation) => boolean` that checks trusted consent attributes. This is separate from `friction.include`. Returning anything but `true` disables follow-up questions, not the existing single-exchange review. Use `selectRequest` to skip the entire review. Enable only if the host permits aggregate reporting to **all cycle readers**, including delegated agents and report recipients.

For private, single-author production conversations, the same decision call classifies the task and how the assistant handled it. Session state keeps at most two pairs of fixed labels, times, a turn reference and a keyed caller/channel fingerprint. Only the labels reach the next review. The extension never sends previous messages, tool arguments or identifiers to the decision model. A context clear, different caller, skipped turn or failed review breaks the chain. Labels older than 30 minutes cannot be reused. Sampling below 100% also reduces consecutive coverage.

`transcripts.followUps.patterns` lists up to three leads by distinct people in a complete cycle window. `repair:deliver:deferred`, for example, means the reviewer inferred a correction after a delivery request got an offer instead of action. The denominator counts people reviewed with prior context. `limitation:schedule` counts people who received a reply describing an unsupported scheduling capability, among all people enrolled and reviewed. One exchange can contribute to both. Each row needs at least 20 measured people and five on either side. Missing rows do not mean zero. These filters are not anonymity guarantees; restrict cycle access and avoid publishing overlapping slices. Neither inference changes ranking, establishes a product limitation or counts as explicit feedback.

Separately, `Report.correctionOutcomes` requires no transcript review. For confidence of at least 0.8, the cycle matches explicit corrections and failure reports to root outcomes by pseudonymous caller, session and turn. Duplicate reports across targets count once. Missing, conflicting or unmatched outcomes, including turns outside the window, count as `unknown`. A completed turn can still be wrong. On complete, gap-free windows, `FindingEvidence.correctionAttribution` also links those corrected root turns to their revisions, root tool calls (with each tool's total root turns for comparison), failed tool or turn signatures, validated transcript labels and prior-window correction counts. Both fields are omitted when there is no qualifying feedback, the evidence is incomplete or observations have gaps.

## Verify setup

Start with the default `propose` mode: configure the services above, deploy the host with eve CLI, then verify readiness. This mode can analyze evidence and create tested draft PRs. Automatic merging/deployment is an additional setup step described below. Switching back to proposal mode also pauses new merge and deployment requests from previously saved release stages; read-only reconciliation and production recovery remain available.

As an authorized caller, ask the agent to check self-improvement setup with a repository checkout (`self-improvement__doctor` with `checkout: true`; `sandbox: true` is a deprecated alias). After configuring the checks below, also use `production: true`. It tests identity/linkage, metadata access, storage/deletion and a real hosted checkout. `self-improvement__status` shows pending PRs, exact heads, gates and next actions. Without an `authorize` callback, it answers only in a private direct conversation initiated by the configured owner.

### Choose who can run it

`owner` is optional. Supply `authorize(request)` instead to let the host decide who may call `self-improvement__cycle`, `status` and `doctor`. The request carries the operation, the verified session `auth` (current caller and initiator), the conversation and the starting schedule. For example, `authorize: ({ auth }) => auth.current?.principalType === "user"` lets any signed-in person run a cycle from any thread. Decide from verified identity, never from message text. While another participant's message is steering the caller's turn (`auth.steeredBy`), these tools and the delegated sessions refuse without asking `authorize`. The caller chooses the evidence window with `hours` (default 24, at most 168 or `privacy.retentionDays` × 24); reports include the analyzed `window`. Whoever starts it, the work runs with the configured service credentials, and delegated coordinator, analyst and maintainer sessions continue only for that person (stored as a pseudonym), or the configured owner.

Checks distinguish **passed**, **failed**, **unavailable** and **pending**. `last completed cycle` stays pending until someone runs a cycle and its decision is stored, then reports how long ago it completed; in ship mode it fails after 48 hours without a completed cycle. Read-only permissions do not prove a signed PR, deployment or rollback executed. Use Vercel Workflow/Sandbox observability for private diagnostics; Slack receipts alone do not establish health.

### Run it

The extension prioritizes capability, correctness, user experience, reliability and performance. It tracks cost but doesn't optimize for cost alone. A run that returns `insufficient-evidence` or `no-findings` doesn't create a PR.

The extension has no built-in schedule; nothing runs until someone asks. After deploying, an authorized person asks the agent for a first run, such as "run self-improvement for the last 24 hours". Afterwards the agent asks whether they want recurring runs and, in a chat channel such as Slack, where results should go. The cadence is theirs to choose. A recurring run is a schedule they create through the host agent's own scheduling tools, so it runs as them and needs the same authorization as an ad-hoc request. Under the default `owner` policy that schedule must run privately; channel delivery comes from `report`.

`self-improvement__cycle` authorizes a caller the host authorizes (by default the configured owner in a private direct conversation or personal schedule), and returns a coordinator delegation when needed. The coordinator's tools enforce a durable state machine; eve hosts its sessions on Vercel Workflow. Recorded runtime call facts prevent task start receipts from completing a stage or releasing its lease. Conditional Blob writes or Postgres leases/fences prevent overlapping work, deterministic branches reconcile uncertain publication, and each cycle resumes an interrupted PR/release. External reviews can remain pending until the next run. A failed immutable head is verified once; a new published head starts fresh verification. Comments, submitted reviews and thread bodies have per-entry and aggregate display limits. Complete-content digests invalidate earlier decisions on edits. Omitted or truncated feedback blocks automatic acceptance, merging and new deployments; all review states and unresolved-thread metadata remain available and blocking. Every cycle still monitors the last production release while analysis or PR review is pending. Release recovery pauses that experiment durably and resumes it after recovery work completes; interrupted release-journal writes are retried before shipped state is cleared. Callers the host does not authorize and forged schedule text cannot start privileged self-improvement.

## Verify candidates and enable shipping

The default policy is `propose`. The coordinator, analyst and coding agent run on Vercel, so you don't need a desktop runner or GitHub Actions. The extension stores evidence and experiment history privately, publishes signed commits, tracks review feedback and checks each new revision.

GitHub tokens stay at the firewall/server; candidate processes receive no production credentials. The publisher supports ordinary non-executable files and refuses secrets, internal runtime directories, workflow files and configured `policy.protectedPaths`. Native signing is needed for executable/symlink/mode changes.

Independent verification checks the **published head** in a fresh sandbox: a clean install with the exact `packageManager`, existing typecheck/test/build scripts and `build:web` when present. Set `verification.commands` if your script names differ. Candidate-reported test results cannot satisfy this gate.

User-visible regressions need an application-specific executable proof. Configure:

```ts
verification: {
  authHeaders: async environment => loadPrivateEvalHeaders(environment),
  smoke: {
    message: "Call calculate for 19 * 23. Return the result.",
    toolName: "calculate",
    expectedOutput: { result: 437 },
  },
  change: verifyChangedBehavior,
  runtime: inspectFreshRuntimeAndBehavior,
  publisher: verifyPublisherSnapshot,
  // Optional: verify the host's bot delivery with a stable ID and receipt.
  delivery: verifyBotDelivery,
},
report: deliverPrivateMaintenanceReport,
release: { deploy: deployWithTrustedEveCli },
policy: {
  mode: "ship",
  requiredChecks: [/* exact required check contexts for this repository */],
},
```

For a named agent such as `/eve/support`, set `verification.smoke.agent` to `"support"`, not a URL. Omit it for `/eve/v1`. If the application must claim the session before it can start a turn, set `verification.smoke.createSessionFirst: true`. The verifier waits for the idle session before sending the message to that session. A failed create does not fall back to a combined request. Other hosts continue to send the first message during creation.

The verifier calls `authHeaders(environment, target)` after checking the deployment. `target` gives the actual HTTPS `origin`, `deploymentId` and source `sha`. This lets a host scope an isolated test identity to a specific deployment and supply the matching `Origin` when required. Existing one-argument callbacks still work. Return a nonempty `Authorization`, `Cookie` or `X-API-Key` header. Never forward a person's session or infrastructure credentials. Redirects are refused. Only the named tool's matching completed result in the smoke message's turn counts. Missing authentication, a refused request or an unrelated result cannot unlock recovery.

The verification/report callbacks supply project-specific **evidence**. Their types are exported from `@eve/self-improvement/core`:

- For an inferred association or a later proposal on a tool with retained history, `recovery({ target, baseline, head, previousHeads, previous, preview })` supplies a `RecoveryPanel` with the development IDs, a fresh challenge roster, every prior regression and a trusted evaluator. See [Test recovery decisions](https://eve.dev/docs/extensions/self-improvement#test-recovery-decisions). The controller validates the host's paired outcomes against this roster before it can mark the proposal verified. Keep fixtures and grades in an independent host-owned store, keyed by tool and the previous roster digest. A commit to the controller ledger atomically advances the tool checkpoint with the experiment. Never let the candidate select or grade the cases.
- `change({ baseline, candidate, preview })` returns `{ head, status, reason }`, optionally real before/after `metrics`. It must exercise the claimed behavior on the exact verified preview. A reproducible bug can use a deterministic regression; population claims need at least 20 comparable samples per cohort.
- `runtime({ deployment, baseline })` returns `{ deploymentId, status, reason, causedByRelease? }` after inspecting actual runtime errors and changed behavior. An unrelated provider failure is insufficient for `causedByRelease: true`.
- `publisher({ sha, deployment })` verifies the publisher/repository snapshot against the merged source and returns a `Check`.
- `delivery({ id, deployment })` and `report(report)` return `{ status: "sent" | "already-sent", id, url }`. Bind sender/recipient on the server, reconcile timeouts with the same ID, and return a confirmed receipt/permalink. Reporting is required for shipping so rollback blockers have an alert route. Bot/channel choice remains the host's; no recipient is hardcoded.

`release.deploy({ sha, project, repository })` is a separate trusted execution boundary. Connect an existing hosted release service that runs eve CLI for the exact merged SHA and configured team/project, preserves lockfiles and old deployments, and reconciles uncertain outcomes. Never implement it by granting publisher/API credentials to a sandbox that runs candidate code or dependency hooks: background processes can use firewall-injected credentials too. The controller sends no credentials in this request and independently verifies the deployed identity and publisher snapshot. Without this executor the extension can propose, but cannot merge for shipping.

The extension confirms an immutable preview's exact team/project/SHA/environment **before** requesting evaluation auth. It reads conversation comments, submitted/inline reviews, unresolved threads, check output and annotations after every push, even when checks pass or skip. The analyst classifies actionable feedback; fixes stay on the same branch and get a new verification/review round. Only the publishing bot’s own addressed threads resolve after independent tests; human and other reviewers retain control of their threads. Drafts become ready automatically when verified; repository-required approvals remain enforced.

Merge requires the exact verified head, all configured checks succeeding, current base, resolved conversations and GitHub's enforced merge policy. Cost savings alone never qualify a candidate. When actual comparable metrics exist, quality/corrections/failures cannot regress, p95 latency may rise at most 5%, and the target must improve at least 10%. Missing samples/pricing are unavailable, not zero or fabricated passes.

Before release, the controller stores and verifies the known-good deployment, immutable URL, SHA and health/runtime baseline. The trusted release service deploys merged main through **eve CLI**; the controller verifies production identity, a fresh authenticated tool event, changed behavior/runtime, publisher identity and configured bot receipt. Monitoring runs immediately and on every later cycle, so keep a recurring schedule while shipping is enabled; `doctor` fails `last completed cycle` in ship mode after 48 hours without one. A verified proposal merged by a human completes as `merged`; a newer production deployment completes old monitoring as `superseded`. Moving main returns unmerged candidates to review and refreshes the production baseline before merge. A deployment that remains unaliased past its reconciliation deadline blocks for inspection without creating duplicates.

A confirmed release regression triggers Vercel's supported rollback to the saved deployment, recovery checks and a signed revert PR through normal checks. Uncertain publishing, deployment, rollback and report outcomes are reconciled before retries. A blocked rollback stops releases and reports urgently. If source advanced or revert conflicts, the ledger preserves that blocker rather than overwriting main. For stronger separation, run the controller in a separately governed agent/project so candidates cannot alter its deployed policy.

## Develop and test

```sh
pnpm install --frozen-lockfile
pnpm --filter @eve/self-improvement typecheck
pnpm --filter @eve/self-improvement test
pnpm --filter @eve/self-improvement build
pnpm --filter @eve/self-improvement test:scenario
```

`pnpm --filter @eve/self-improvement test:blob <consumer-directory>` exercises real Blob concurrency, recovery, anonymous-read rejection and physical deletion with private store credentials, then removes its synthetic namespace.

The tests exercise privacy, source pagination, waiting sessions, quality gates, auth isolation, signed-head checks, publishing/rollback recovery and Blob lease/retention/recovery behavior, plus real Postgres SQL using an isolated embedded PostgreSQL engine. Set `EVE_SELF_IMPROVEMENT_TEST_DATABASE_URL` to run against a disposable native PostgreSQL database. Synthetic fixtures are isolated from production statistics.

`test:scenario` installs a packed tarball and the built workspace eve package
with a clean npm install in a fresh app, then compiles every contribution.
It verifies installation without the optional Postgres driver. The offline build
skips Sandbox prewarming; its output is not deployable. Set
`EVE_SELF_IMPROVEMENT_HOSTED_CONSUMER=1` with private Vercel Sandbox credentials to
exercise template preparation. Actual checkout is tested by
`doctor({checkout:true})`. The independent verifier opens a fresh Sandbox SDK
instance, separate from the maintainer's eve session.

To verify local runtime authorization and recovery, retain a consumer with `EVE_SELF_IMPROVEMENT_KEEP_CONSUMER=1 pnpm --filter @eve/self-improvement test:scenario`, then run `pnpm --filter @eve/self-improvement test:runtime <retained-consumer-directory>` with private Blob credentials. Set `EVE_SELF_IMPROVEMENT_TEST_DATABASE_URL` instead to exercise disposable Postgres. It uses real eve dispatch/tools/hooks with labeled model/provider fixtures, disables OTel export and deletes only its random synthetic namespace afterward.

For a real maintainer checkout/edit/test, also set `EVE_SELF_IMPROVEMENT_TEST_HOSTED_CONFIG` to JSON `{project:{teamId,projectId},repository:{owner,name},sha:<full immutable SHA>}`, plus private `EVE_SELF_IMPROVEMENT_GITHUB_TOKEN` and Vercel Sandbox credentials. This only edits a disposable sandbox, deliberately never publishes, and stops the maintainer's compute after its turn. Without the hosted option, only private storage credentials are needed.

No service, schedule or production migration starts merely by unpacking this archive. Install/mount it, configure identities and evidence, deploy with `eve link` / `eve deploy`, then ask the agent for a first run. `doctor` keeps unobserved provider/production checks pending.

## Source

This package is developed in the public [eve repository](https://github.com/vercel/eve/tree/main/packages/eve-self-improvement) and released as `@eve/self-improvement`.
