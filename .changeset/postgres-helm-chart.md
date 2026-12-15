---
"eve": minor
---

Support the `@workflow/world-postgres` Helm chart for self-hosted agents on Kubernetes.

The built server serves the chart's backlog endpoints on `WORKFLOW_ROLE=service` pods, skips authored schedules on `WORKFLOW_ROLE=worker` pods, and refuses `WORKFLOW_ROLE=prune` with the bundled pruner command to use instead. On shutdown, eve waits `WORKFLOW_POSTGRES_SHUTDOWN_GRACE_MS` longer for running deliveries to finish.
