# Containers killed for memory

Runbook ID: KST-RB-108

## When to use

Pods restart with OOMKilled more than three times in an hour.

## Steps

1. List recent OOM kills with `kestrelctl pods oom --since 1h`.
2. Capture a heap snapshot from a live pod with `kestrelctl pods heapdump --pod <pod>`.
3. Roll back the service if the restarts began after a deploy.
4. Raise the memory limit by 25 percent as a stopgap.
5. Attach the heap snapshot to the incident ticket.

## Escalation

Page the owning service team if OOM kills continue after rollback.
