# Primary database unreachable

Runbook ID: KST-RB-101

## When to use

Writes fail with connection refused or the primary health check is red for more than two minutes.

## Steps

1. Confirm the primary is down with `kestrelctl db health --cluster payments`.
2. Freeze schema migrations in the deploy pipeline.
3. Promote the healthiest replica with `kestrelctl db promote-replica --cluster payments`.
4. Point the write DSN at the new primary and restart the ledger workers.
5. Open a ticket to rebuild the old primary as a replica.

## Escalation

Page the database team if promotion fails or replication lag was above 30 seconds.
