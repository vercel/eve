---
name: decompose-goal
description: "Break a multi-part task or goal into small, independent pieces with explicit file scope. Use when work spans multiple areas or threads, not for a single scoped edit."
---

# Split work by what can change independently

Read the request, related threads and open PRs first. Confirm the repo, target branch, constraints
and how completion is verified. Ask about any missing decision that would change the plan. A broad
goal doesn't authorize spending money, weakening checks or merging.

Keep one short plan in the thread. For each piece, state the outcome, prerequisites, expected file
reads and writes, and the check that verifies it. Include generated files, configs and shared
fixtures. Use repo-relative paths; a directory covers its children. Start broad when uncertain and
narrow after reading the code.

Group edits that touch the same files into sequential steps, and separate independent areas so they
don't collide:

- Shared contract first: update a type or schema (`packages/types/user.ts`) before downstream callers.
- Independent consumers in parallel: update disjoint packages (`packages/web/`, `packages/cli/`) once
  the shared contract lands.
- Combined verification last: run cross-package checks once dependent pieces are in place.

Use existing work threads where possible, linking each to the plan and its prerequisites. Posting a
plan doesn't start workers: the factory ignores its own ordinary posts. Without separate workers,
take one piece at a time in this thread. Don't start another thread's work or schedule fan-out.
Follow claim-work before editing and validate-work before reporting done. Stop at the agreed scope
or limit, and report verified outcomes and open tradeoffs rather than intermediate dead ends.
