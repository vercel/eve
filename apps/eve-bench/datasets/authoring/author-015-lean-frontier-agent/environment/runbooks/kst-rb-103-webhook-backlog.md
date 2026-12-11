# Payment webhook backlog

Runbook ID: KST-RB-103

## When to use

Merchant webhook delivery queue is older than ten minutes.

## Steps

1. Measure the backlog with `kestrelctl webhooks backlog --region all`.
2. Find merchants whose endpoints return 5xx and pause them with `kestrelctl webhooks pause --merchant <id>`.
3. Scale the webhook dispatcher to 3x its current replicas.
4. Replay paused merchants once their endpoints recover.
5. Confirm the oldest message is under two minutes old.

## Escalation

Page the integrations team if the backlog keeps growing after scaling.
