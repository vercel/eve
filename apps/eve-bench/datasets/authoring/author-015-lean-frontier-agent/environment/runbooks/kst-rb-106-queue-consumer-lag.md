# Event stream consumer lag

Runbook ID: KST-RB-106

## When to use

Ledger consumer group lag exceeds 100,000 events.

## Steps

1. Inspect lag per partition with `kestrelctl streams lag --group ledger`.
2. Restart stuck consumers with `kestrelctl streams restart --group ledger`.
3. If one partition is hot, move its consumer to a dedicated worker.
4. Check for poison messages in the dead-letter topic.
5. Watch lag until it drains below 1,000 events.

## Escalation

Page the ledger team if lag grows for more than 15 minutes after restarts.
