# Disk nearly full

Runbook ID: KST-RB-107

## When to use

A host reports more than 90 percent disk usage.

## Steps

1. Find the largest directories with `kestrelctl host du --host <host> --top 10`.
2. Rotate and compress logs with `kestrelctl host rotate-logs --host <host>`.
3. Delete build caches older than seven days.
4. If usage is still above 85 percent, grow the volume by 50 percent.
5. Add the host to the weekly capacity review.

## Escalation

Page the infrastructure team if usage reaches 98 percent.
