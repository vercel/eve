---
"eve": patch
---

Update the bundled Workflow runtime and worlds to Workflow 5.10.1 and enable speculative decisions by default.

Updates `@workflow/core` to 5.10.1, `@workflow/errors` to 5.2.5, `@workflow/world` to 5.4.5, `@workflow/world-local` to 5.6.6, and `@workflow/world-vercel` to 5.10.1. Workflow runs started through `eve` now default to `allowSpeculativeDecisions: true` so sequential steps run ahead across open hooks instead of waiting for every intermediate event write; set `WORKFLOW_ALLOW_SPECULATIVE_DECISIONS=0` (or `"false"`) to disable speculative decisions.

**Upgrade notes for self-hosted Postgres:** Upgrade `@workflow/world-postgres` to 5.6.3 and run `bootstrap` before deploying so migrations `0035` and `0036` apply and speculative decisions take effect on Postgres. For rolling deployments sharing a Postgres queue with older `eve` processes, deploy with `WORKFLOW_ALLOW_SPECULATIVE_DECISIONS=0` until every worker is running the new version.
