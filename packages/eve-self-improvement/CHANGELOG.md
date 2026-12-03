# @eve/self-improvement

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
