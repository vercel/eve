---
name: decompose-goal
description: "Plan an approved repository goal with several independent changes or repeated benchmark attempts. Use before splitting work across threads, not for a single scoped edit."
---

# Split a goal by what can change independently

Read the request, related threads and open PRs first. Confirm the repo, target branch, baseline,
success measure, guardrails and any spending or PR limits. Ask about a missing decision that
would change the work. A goal doesn't authorize spending money, changing the benchmark or merging.

Keep one short plan in the goal thread. For each piece, give the outcome, prerequisites, expected
reads and writes, and the check that would disprove success. Include generated files, shared
fixtures and named resources such as a GPU slot. Use repo-relative paths; a directory covers its
children. Start broad when uncertain and narrow after inspection.

For example, to shorten CI without dropping tests:

- Cache installs: read `pnpm-lock.yaml`, write `.github/workflows/test.yml`, compare cold and warm runs.
- Split test jobs: write the same workflow, so build on the cache change rather than racing it.
- Speed up fixture setup: write `test/fixtures/setup.ts`, keep the same test inventory. This can run independently, but measure the combined result again.

Use existing authorized work threads where possible. Link each to the plan and its prerequisites.
Posting a plan doesn't start workers: the factory ignores its own ordinary posts. Without separate
workers, take one piece at a time in this thread. Don't start another thread's work or schedule
fan-out. Follow claim-work before editing and validate-work before accepting an improvement.
Stop at the agreed limit or when gains fall within measurement noise. Report the best verified
result and remaining tradeoffs, not a stream of unsuccessful attempts.
