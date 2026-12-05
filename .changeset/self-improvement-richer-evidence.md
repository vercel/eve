---
"@eve/self-improvement": minor
---

Give self-improvement richer, still content-free evidence so the analyst can tell an agent bug from expected tool behavior. Observations now keep a failed call's error class and code (never its message), content-free attributes such as a numeric `exitCode` and short `status`, and a `degraded` flag when a call returns a failure result such as a non-zero exit code; degraded calls count as failures and are written immediately. A new `telemetry.classify` option lets hosts add their own bounded attributes, such as a subcommand or error category, per tool.

Tool calls in delegated subagent sessions are now observed with pseudonymous parent and root sessions, while the self-improvement coordinator, analyst, and maintainer exclude their own calls from analysis. Observations that cannot be written leave a `gap` record, so reports say when counts are lower bounds.

Each selected finding stores a pseudonymous breakdown with the experiment: outcomes, error codes, attribute values, session and caller concentration, the outcomes of affected turns, in-turn recovery and same-input retries, revisions, an hourly series, latency, feedback, the prior window, and recent examples. The analyst also receives an overview of every tool, turn outcomes, declined calls, and Agent Runs statuses, and can close a finding with `{"decision":"no-action"}` instead of the run ending as `interrupted`. `self-improvement__doctor` failures now name the failing step and the provider's HTTP status.
