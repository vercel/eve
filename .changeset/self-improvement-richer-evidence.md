---
"@eve/self-improvement": minor
---

Give self-improvement richer, content-free evidence so the analyst can tell an agent bug from expected tool behavior.

Observations now keep a failed call's error class and code when they are short identifiers (never its message), content-free attributes such as a numeric `exitCode` and short `status`, and a `degraded` flag when a call returns a failure result such as a non-zero exit code; degraded calls count as failures and are written immediately. A new `telemetry.classify` option lets hosts add their own bounded attributes, such as a subcommand or error category, per tool.

A new opt-in `telemetry.traces` option reads the Agent Runs trace of recent runs with the configured Vercel credential and keeps only content-free aggregates: run, turn and tool-call statuses, error codes, finish reasons, step counts, tool-call bursts, decision outcomes, session-limit stops, durations, and token usage and cache hit ratio. Messages, reasoning, and tool inputs and outputs are discarded as each trace is read. Trace aggregates add findings, travel with the experiment, and appear in reports and `doctor`.

Tool calls in delegated subagent sessions are now observed with pseudonymous parent and root sessions, while the self-improvement coordinator, analyst, and maintainer exclude their own calls from analysis. Observations that cannot be written leave a `gap` record, so reports say when counts are lower bounds.

Each selected finding stores a pseudonymous roll-up with the experiment (counts and breakdowns only, no individual calls or timestamps; Agent Runs stays the durable record), and the analyst also receives an overview of every tool, turn outcomes, declined calls, and Agent Runs statuses. The analyst can close a finding with `{"decision":"no-action"}` instead of the run ending as `interrupted`, and `self-improvement__doctor` failures now name the failing step and the provider's HTTP status. Doctor's GitHub check now accepts a GitHub App installation token that reports `push: false` when the installation covers the configured repository.
