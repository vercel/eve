---
"eve": patch
---

Update Workflow to 5.10.0 and start new runs with speculative decisions, so a session's steps start before the previous step's events are written while it awaits its inbox hook.

- Update bundled `@workflow/core` and `@workflow/world-vercel` to `5.10.0`, `@workflow/world` to `5.4.5`, `@workflow/world-local` to `5.6.6`, and `@workflow/errors` to `5.2.5`. The workspace `@workflow/world-postgres` catalog moves to `5.6.3`.
- Every run eve starts sets `allowSpeculativeDecisions`, unless `WORKFLOW_ALLOW_SPECULATIVE_DECISIONS` is `0` or `false` where the run starts. Runs keep the choice they started with; `WORKFLOW_ALLOW_SPECULATIVE_DECISIONS=0` where a run executes turns it off there for every run. Runs started before this release are unchanged.
- With the option on, a step can run on a branch the run never records when its invocation loses its event writes while an outside event, such as a new message, lands. See [Speculative Decisions](https://workflow-sdk.dev/docs/advanced/speculative-decisions) for the trade-off.
