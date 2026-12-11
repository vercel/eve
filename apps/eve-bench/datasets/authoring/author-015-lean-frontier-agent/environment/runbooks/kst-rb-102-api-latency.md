# API latency spike

Runbook ID: KST-RB-102

## When to use

Public API p99 latency is above 1.5 seconds for five minutes.

## Steps

1. Check the latest deploy with `kestrelctl deploys list --service api --limit 3`.
2. If a deploy landed in the last hour, roll it back with `kestrelctl deploys rollback --service api`.
3. Otherwise compare per-route latency in the API dashboard and find the slowest route.
4. Raise the API autoscaling floor by 50 percent.
5. Post a status update every 30 minutes while p99 stays high.

## Escalation

Page the API team if latency is still elevated 20 minutes after rollback.
