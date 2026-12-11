# Card processor outage

Runbook ID: KST-RB-109

## When to use

Authorization failures from the primary card processor exceed 5 percent.

## Steps

1. Confirm the failure rate with `kestrelctl processors health --name primary`.
2. Fail over card traffic with `kestrelctl processors failover --to secondary`.
3. Tell support which card brands are affected.
4. Check the processor's public status page every 15 minutes.
5. Fail back once the primary error rate is under 1 percent for 30 minutes.

## Escalation

Page the payments team before failing over during peak hours.
