# Traffic surge or DDoS

Runbook ID: KST-RB-110

## When to use

Edge request rate is more than 5x the weekly baseline.

## Steps

1. Identify top sources with `kestrelctl edge top-sources --window 10m`.
2. Turn on the challenge rule with `kestrelctl edge challenge --enable`.
3. Block abusive ASNs that send more than 20 percent of traffic.
4. Confirm checkout success rate stays above 98 percent.
5. Turn off the challenge rule once traffic returns to baseline.

## Escalation

Page the security team if attack traffic reaches checkout or login.
