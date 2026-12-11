# DNS records wrong or missing

Runbook ID: KST-RB-105

## When to use

Customers report NXDOMAIN or traffic resolving to an old address.

## Steps

1. Diff live records against the zone file with `kestrelctl dns diff --zone kestrel.dev`.
2. Revert the last zone change with `kestrelctl dns revert --zone kestrel.dev`.
3. Lower the TTL on affected records to 60 seconds.
4. Check resolution from three regions.
5. Restore the normal TTL once traffic is correct for one hour.

## Escalation

Page the networking team if the zone file itself is wrong.
