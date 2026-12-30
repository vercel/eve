# @eve/self-improvement

## 0.10.0

Released 2026-12-30 · [Compare with 0.9.1](https://github.com/vercel/eve/compare/%40eve%2Fself-improvement%400.9.1...%40eve%2Fself-improvement%400.10.0)

### Features

- Add per-turn correction attribution to `FindingEvidence.correctionAttribution` so cycle analysis can see which revisions, root tools, failure signatures, transcript labels and prior-window rates align with explicitly corrected turns. ([#8336](https://github.com/vercel/eve/pull/8336))
- Expand self-improvement cycles into an automated Sentry-style triage loop: rank up to 10 diversified findings weighted by distinct callers affected, split recurring named tool failure signatures into separate issues, surface adjusted-input self-healing, later-turn human recovery, and cross-tool failure themes, advance through queued findings in the same cycle on `no-action`, and persist per-finding investigation memory with cross-base rejection cooldowns (`2`, `4`, then `7` days unless a finding spikes). ([#8336](https://github.com/vercel/eve/pull/8336))

### Dependencies

- Updated eve to 1.31.0.

## 0.9.1

Released 2026-12-25 · [Compare with 0.9.0](https://github.com/vercel/eve/compare/%40eve%2Fself-improvement%400.9.0...%40eve%2Fself-improvement%400.9.1)

### Features

- Upgrade vendored runtime dependencies (`@vercel/sandbox` 5.4.1, `@vercel/connect` 3.0.8, `@vercel/oidc` 6.0.8, `@vercel/queue` 0.12.1, `@modelcontextprotocol/server` 2.6.0, `chat` 4.49.0, and `ai` 7.1.20) to shrink duplicate runtime bundles, adopt native `McpServer.registerResource()` registration (including the `skill://{+path}` resource template) and structured MCP SDK logging, support named Vercel Drive snapshot mounts (`VercelSandboxMount`), add `CardText` `color` support, and align `@eve/self-improvement` and `@eve/video` with the updated SDKs. ([#8322](https://github.com/vercel/eve/pull/8322))

### Dependencies

- Updated eve to 1.28.0.

## 0.9.0

Released 2026-12-22 · [Compare with 0.8.2](https://github.com/vercel/eve/compare/%40eve%2Fself-improvement%400.8.2...%40eve%2Fself-improvement%400.9.0)

### Features

- Self-improvement reports now show how corrected turns ended and can identify recurring follow-up requests from consenting users without retaining prior messages. ([#8198](https://github.com/vercel/eve/pull/8198))

### Dependencies

- Updated eve to 1.25.0.

## 0.8.2

Released 2026-12-21 · [Compare with 0.8.1](https://github.com/vercel/eve/compare/%40eve%2Fself-improvement%400.8.1...%40eve%2Fself-improvement%400.8.2)

### Features

- Update `@vercel/blob` to `3.0.1` so vendored and bundled Blob SDK builds drop `undici` and other removed runtime dependencies.
  Also removes the obsolete `undici` replacement rule and `scripts/shims/fetch.mjs` from `eve`'s vendor policy, along with the removed transitive license notices from `@eve/self-improvement`. ([#8138](https://github.com/vercel/eve/pull/8138))

### Dependencies

- Updated eve to 1.22.0.

## 0.8.1

Released 2026-12-19 · [Compare with 0.8.0](https://github.com/vercel/eve/compare/%40eve%2Fself-improvement%400.8.0...%40eve%2Fself-improvement%400.8.1)

### Features

- Update `@vercel/blob` to `3.0.0` and `@vercel/oidc` to `6.0.5` for DPoP local OIDC token refresh support and aligned vendored OIDC copies. ([#8068](https://github.com/vercel/eve/pull/8068))

### Dependencies

- Updated eve to 1.21.0.

## 0.8.0

Released 2026-12-18 · [Compare with 0.7.0](https://github.com/vercel/eve/compare/%40eve%2Fself-improvement%400.7.0...%40eve%2Fself-improvement%400.8.0)

### Features

- Group recurring tool failures, test possible causes against later sessions and let tools reject repeated invalid input before execution.
  Use `toolFailure` and `guardToolInput` from `@eve/self-improvement/telemetry` for deterministic input validation. The guard is opt-in. `Report.failureCoverage.learning` separates blocked calls, unsuccessful retries and observed recoveries. A recovery now requires the next non-overlapping attempt with the same tool, caller and input to succeed in the same turn. Do not compare these counts with earlier same-tool success counts.
  A trusted `verification.recovery` challenge now checks proposals based on inferred associations and later fixes for the same tool. Within ledger retention, each new experiment must preserve earlier wins across base changes and solve fresh cases. The host can supply an independent reference so the proposal must beat both alternatives. These changes still require human review. ([#8009](https://github.com/vercel/eve/pull/8009))

## 0.7.0

Released 2026-12-17 · [Compare with 0.6.0](https://github.com/vercel/eve/compare/%40eve%2Fself-improvement%400.6.0...%40eve%2Fself-improvement%400.7.0)

### Features

- Classify failed tool calls from structured diagnostics and rank recurring gaps in failure attribution.
  Use `toolFailureCategory` from `@eve/self-improvement/telemetry` to label failures before a tool adapter replaces the original error. Cycle reports now include `failureCoverage` counts when tools fail. The comparison measures how often the structured and message-based classifiers disagree on the same calls. A `classification` finding can prompt an investigation of a missing diagnostic without treating an unknown cause as a tool defect. ([#7986](https://github.com/vercel/eve/pull/7986))

### Dependencies

- Updated eve to 1.19.0.

## 0.6.0

Released 2026-12-16 · [Compare with 0.5.1](https://github.com/vercel/eve/compare/%40eve%2Fself-improvement%400.5.1...%40eve%2Fself-improvement%400.6.0)

### Features

- Set `telemetry.transcripts` to identify recurring answer quality issues from completed user requests and agent replies.
  The extension keeps only a fixed label on each reviewed turn. Reports separate inferred `friction` patterns from explicit feedback and show how many exchanges the model could review. ([#7928](https://github.com/vercel/eve/pull/7928))
- Add an opt-in weekly report of the three most common chat problems by distinct people, with separate access controls and optional sharing of selected signals with self-improvement cycles. ([#7877](https://github.com/vercel/eve/pull/7877))

### Bug Fixes

- Preserve provider-qualified model IDs in trace summaries and recover missing framework versions from trace metadata. ([#7927](https://github.com/vercel/eve/pull/7927))

### Dependencies

- Updated eve to 1.17.0.

## 0.5.1

Released 2026-12-14 · [Compare with 0.5.0](https://github.com/vercel/eve/compare/%40eve%2Fself-improvement%400.5.0...%40eve%2Fself-improvement%400.5.1)

### Bug Fixes

- Have authorized self-improvement runs open tested draft PRs for reproducible gaps in evidence collection without asking for separate permission.
  When missing information prevents diagnosis, the analyst can target the gap itself, such as a missing failure category. The same privacy, verification and release policies apply. Sparse traffic alone still does not justify a PR. ([#7783](https://github.com/vercel/eve/pull/7783))

### Dependencies

- Updated eve to 1.13.0.

## 0.5.0

Released 2026-12-13 · [Compare with 0.4.0](https://github.com/vercel/eve/compare/%40eve%2Fself-improvement%400.4.0...%40eve%2Fself-improvement%400.5.0)

### Features

- Categorize failed tool calls by default, so findings say what kind of failure happened without host classification code.
  Every failed or degraded call now gets an `errorCategory` inferred from its shell exit code, HTTP status or error text, an `httpStatus` when the text names one, an `errorShape` HMAC that groups unknown errors without storing their text, and a `failure` signature that ties the category to the command, such as `gh run view:not_found` or `weather.forecast:rate_limit`. Values from `telemetry.classify` still win, except an `errorCategory` of `other`, which counts as unset. A cycle adds an evidence reason when a quarter or more of the window's failures have no category, listing the most common unknown shapes. ([#7619](https://github.com/vercel/eve/pull/7619))
- Give the analyst a per-signature breakdown of a finding's failures, and report a trace finding's principals from the window's observations.
  Each failure signature now lists its failures, sessions, principals, unrecovered count and prior-window failures, so a finding shows whether one command and error category is spreading or rising. Trace-derived findings no longer report zero principals when observations show who was affected. ([#7635](https://github.com/vercel/eve/pull/7635))

### Bug Fixes

- Keep command signatures consistent with inferred error categories and show which tools account for uncategorized failures.
  The analyst now sees the most common unknown failure groups across the window, including exit codes, statuses and keyed shapes when available. Calls with no usable error text are counted separately from observations that predate that signal. A standard `:other` placeholder now follows the resolved category in both current and prior windows without replacing custom signatures. ([#7754](https://github.com/vercel/eve/pull/7754))
- Harden sandbox network policy leases, pre-read size limits, and command timeouts in `@eve/self-improvement` and `@eve/agent-browser`, pin `@eve/video` manifest protocols and catalog-driven capabilities, replace unsafe casts and regex claim settlement in `@eve/board`, and embed built-in computer-use and git scripts as raw asset imports. ([#7695](https://github.com/vercel/eve/pull/7695))

### Dependencies

- Updated eve to 1.12.0.

## 0.4.0

Released 2026-12-10 · [Compare with 0.3.0](https://github.com/vercel/eve/compare/%40eve%2Fself-improvement%400.3.0...%40eve%2Fself-improvement%400.4.0)

### Features

- Write each telemetry flush as one batch instead of one record per tool call, so a busy agent no longer writes two Blob objects for every call.
  `Storage` now requires `observeMany()`. The Blob store groups a flush by UTC hour and writes one object and one index marker per group, and the Postgres store inserts a flush with one statement. A failed flush is reported as one unit. Earlier single-observation Blob objects are no longer read. A window now reads up to 50,000 observations from at most 10,000 stored objects, newest first. ([#7509](https://github.com/vercel/eve/pull/7509))
- Pass a failed call's error message to `telemetry.classify`, and count only trace turns that started inside the analyzed window.
  `ToolCallFacts.error` now carries `message`, so a host can derive a content-free category, such as a provider's rate-limit or missing-scope error, when a tool reports only a generic code like `ACTION_RESULT_FAILED`. The message is never stored. Trace aggregates used to count every turn in each run's session, including turns before the window, which inflated trace findings beside the window's own observations. ([#7578](https://github.com/vercel/eve/pull/7578))
- Remove the built-in daily schedule and the `cron` and `timezone` options, so nothing runs until an authorized person asks.
  After an ad-hoc run, the agent offers to set up a recurring personal schedule and, in chat channels like Slack, asks where results should go. `doctor` replaces the scheduled-occurrence and schedule-configuration checks with `last completed cycle`, which reports how long ago a cycle completed and fails in ship mode after 48 hours without one, and the app schedule identity can no longer start or continue cycles.
  Expired telemetry is purged at most hourly while observations are written, so retention holds without a schedule. Every cycle's own session and its delegated work are excluded from the next window's evidence. ([#7399](https://github.com/vercel/eve/pull/7399))

### Bug Fixes

- Accept an analyst's `no-action` decision whatever the length of its reason, and name single-observation objects from before batching when they are skipped.
  The analyst is now told to keep each reply field under 4,000 characters. A `no-action` reason longer than that used to fail validation and fall through to the hypothesis schema, so the cycle was interrupted with an error about missing `hypothesis`, `change` and `regression` fields. The reason is now stored truncated to 4,000 characters, and an invalid `no-action` reply names its own problem. ([#7528](https://github.com/vercel/eve/pull/7528))
- Read the newest 10,000 observations in a window instead of the oldest, and report why turn telemetry is incomplete.
  When a window holds more observations than the cap, the evidence now names how many were read and the oldest time covered. When observation reads fail, it counts each failure by error type (for example `BlobServiceRateLimited`, `missing body`, or `unmatched body`), and the Blob store logs one content-free warning with those counts and the read duration. ([#7498](https://github.com/vercel/eve/pull/7498))
- Read Agent Runs traces through the public `agent-runs` endpoint with `trace=1`, so trace aggregates no longer fail with HTTP 404 on every run.
  A trace too large to return whole (HTTP 413) is read by turn through its turn index and chunks instead of being counted as failed, and a rate-limited or unavailable read (HTTP 429 or 503) is retried once within the trace deadline. ([#7495](https://github.com/vercel/eve/pull/7495))

### Dependencies

- Updated eve to 1.11.0.

## 0.3.0

Released 2026-12-07 · [Compare with 0.2.0](https://github.com/vercel/eve/compare/%40eve%2Fself-improvement%400.2.0...%40eve%2Fself-improvement%400.3.0)

### Features

- Let hosts decide who may run self-improvement, so no person's identity has to be committed to source.
  A new `authorize` callback replaces the single `owner` check for `self-improvement__cycle`, `status`, and `doctor`, in any conversation the host allows, and `owner` is now optional. `self-improvement__cycle` takes an `hours` window (default 24, up to the observation retention or 168), and reports include the analyzed `window`. Delegated coordinator, analyst, and maintainer sessions continue only for the person whose request started the cycle, the configured owner, or the app schedule.
  `EVE_SELF_IMPROVEMENT_HMAC_SECRET` is now optional: without it or `privacy.hmacSecret`, the private store generates a random pseudonymization key on first use and keeps it with the ledger. `self-improvement__doctor` takes `checkout` for the repository checkout check; `sandbox` remains a deprecated alias.
  While another participant's message is steering the caller's turn, `self-improvement__cycle`, `status`, `doctor`, and delegated sessions refuse without asking `authorize`. ([#7361](https://github.com/vercel/eve/pull/7361))
- Give self-improvement richer, content-free evidence so the analyst can tell an agent bug from expected tool behavior.
  Observations now keep a failed call's error class and code when they are short identifiers (never its message), content-free attributes such as a numeric `exitCode` and short `status`, and a `degraded` flag when a call returns a failure result such as a non-zero exit code; degraded calls count as failures and are written immediately. A new `telemetry.classify` option lets hosts add their own bounded attributes, such as a subcommand or error category, per tool.
  A new opt-in `telemetry.traces` option reads the Agent Runs trace of recent runs with the configured Vercel credential and keeps only content-free aggregates: run, turn and tool-call statuses, error codes, finish reasons, step counts, tool-call bursts, decision outcomes, session-limit stops, durations, and token usage and cache hit ratio. Messages, reasoning, and tool inputs and outputs are discarded as each trace is read. Trace aggregates add findings, travel with the experiment, and appear in reports and `doctor`.
  Tool calls in delegated subagent sessions are now observed with pseudonymous parent and root sessions, while the self-improvement coordinator, analyst, and maintainer exclude their own calls from analysis. Observations that cannot be written leave a `gap` record, so reports say when counts are lower bounds.
  Each selected finding stores a pseudonymous roll-up with the experiment (counts and breakdowns only, no individual calls or timestamps; Agent Runs stays the durable record), and the analyst also receives an overview of every tool, turn outcomes, declined calls, and Agent Runs statuses. The analyst can close a finding with `{"decision":"no-action"}` instead of the run ending as `interrupted`, and `self-improvement__doctor` failures now name the failing step and the provider's HTTP status. Doctor's GitHub check now accepts a GitHub App installation token that reports `push: false` when the installation covers the configured repository. ([#7395](https://github.com/vercel/eve/pull/7395))

### Dependencies

- Updated eve to 1.10.0.

## 0.2.0

Released 2026-12-03 · [Compare with 0.1.3](https://github.com/vercel/eve/compare/%40eve%2Fself-improvement%400.1.3...%40eve%2Fself-improvement%400.2.0)

### Features

- Allow the authenticated configured owner to invoke `self-improvement__cycle` ad-hoc in a private direct conversation or from a personal schedule, add optional `timezone`, sub-daily cron analysis slots, prior-window baseline comparison, and host `signals` findings, include analyst hypotheses in reports, isolate observations to production deployments, count explicit `failure` feedback, and record delegated subagent calls in observation and feedback targets. ([#7242](https://github.com/vercel/eve/pull/7242))

### Dependencies

- Updated eve to 1.8.0.

## 0.1.3

Released 2026-12-03 · [Compare with 0.1.2](https://github.com/vercel/eve/compare/%40eve%2Fself-improvement%400.1.2...%40eve%2Fself-improvement%400.1.3)

### Bug Fixes

- Allow GitHub App installation tokens (which omit `repo.permissions` on `GET /repos`) to pass `doctor`'s GitHub source access check, and resolve candidate/PR tree entries non-recursively by path instead of fetching truncated recursive root trees on large monorepos. ([#7052](https://github.com/vercel/eve/pull/7052))
- Harden `@eve/self-improvement` for high-traffic agents and monorepos: avoid reading live observation blobs during purge, tolerate individual Blob read/delete failures in purge and observation queries, scope `doctor` purge to control records, raise default Agent Runs pagination to 100 pages, preserve concrete failure/correction findings on partial observation windows, prevent `propose`-mode `update-branch` loops, filter subdirectory `pnpm` installs, bound check-run payloads, and log sanitized failure diagnostics. ([#7086](https://github.com/vercel/eve/pull/7086))

### Dependencies

- Updated eve to 1.7.0.

## 0.1.2

Released 2026-12-01 · [Compare with 0.1.1](https://github.com/vercel/eve/compare/%40eve%2Fself-improvement%400.1.1...%40eve%2Fself-improvement%400.1.2)

### Features

- Buffer healthy tool observations until `turn.paused` or `turn.settled` and skip the pre-read before conditional Blob writes so telemetry no longer blocks every tool call.
  Non-`"completed"` tool outcomes still write immediately in `"call.settled"` so failure signals are preserved; healthy `"completed"` tool calls buffered inside a step that is interrupted mid-step before saving state are best-effort. ([#6932](https://github.com/vercel/eve/pull/6932))

### Dependencies

- Updated eve to 1.6.1.

## 0.1.1

Released 2026-11-20 · [Compare with 0.1.0](https://github.com/vercel/eve/compare/%40eve%2Fself-improvement%400.1.0...%40eve%2Fself-improvement%400.1.1)

### Bug Fixes

- Fix `eve build` for an app that imports `eve/extensions/code/sandbox` and also mounts `@eve/self-improvement`.
  The self-improvement maintainer mounts its own `code` extension, so the build rejected the app's `installCodeTooling` import as belonging to two mounts. An app import now binds to the app's mount and skips mounts nested inside another extension. The coordinator's `step` tool input is now an object with an `action` enum instead of a root-level union, which Claude rejects. ([#6725](https://github.com/vercel/eve/pull/6725))

### Dependencies

- Updated eve to 1.3.0.

## 0.1.0

Released 2026-11-20 · [View commits](https://github.com/vercel/eve/commits/%40eve%2Fself-improvement%400.1.0)

### Features

- Add `@eve/self-improvement` for scheduled, evidence-backed improvements to eve agents on Vercel.
  The extension analyzes minimized Agent Runs telemetry, stores private evidence in Vercel Blob, creates and reconciles tested GitHub PRs, and reports each nightly decision through the host agent. Proposal mode is the default; automatic shipping requires independent application checks and a trusted release service. ([#6660](https://github.com/vercel/eve/pull/6660))

### Dependencies

- Updated eve to 1.2.0.
