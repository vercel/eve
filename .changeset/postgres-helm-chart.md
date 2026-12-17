---
"eve": minor
---

Support the `@workflow/world-postgres` Helm chart for self-hosted agents on Kubernetes.

The built server serves the chart's backlog endpoints on `WORKFLOW_ROLE=service` pods, skips authored schedules on `WORKFLOW_ROLE=worker` pods, and refuses `WORKFLOW_ROLE=prune` with the bundled pruner command to use instead. `WORKFLOW_POSTGRES_SHUTDOWN_GRACE_MS` extends how long `eve start` waits for the server process and the World to close. It doesn't change the 5-second limits after which the HTTP server closes connections and `@workflow/world-postgres` 5.7.0 and earlier abort running deliveries.
