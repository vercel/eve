---
name: validate-work
description: "Verify changes and decide what to rerun when the base branch moves or checks finish asynchronously. Use before relying on earlier results or repeating expensive checks."
---

# Check what changed before repeating expensive work

Verify changes against real command, test or CI output. A label, summary or another worker's claim
of success isn't proof. When a task targets a specific metric, keep the measurement command and
guardrails unchanged between before and after so improvements aren't an artifact of weaker checks.

Record one compact receipt per check in the work thread (`vb reply <root> "<receipt>" --no-sync`).
Never include credentials, raw logs or sensitive environment values.

```text
check: <command and arguments>
revision: <base SHA> -> <tested tree ID or commit SHA>
inputs: <relevant code, config, lockfile and fixture paths>
result: <exit status, key outcome, job or PR link>
```

- Include uncommitted and generated files in what was tested, or mark the result non-reusable.
- After a rebase or merge from the base branch, compare the tested tree and current tree rather than
  commit IDs alone: `git diff --name-status <tested-tree> <current-tree>` shows added, modified and
  deleted files. Unrelated changes (such as docs or a separate package) can leave a scoped check
  valid; changes to shared dependencies, configs or fixtures invalidate it.
- Reuse a passing local check only when all relevant inputs, command and runtime environment are
  demonstrably identical. Otherwise rerun the affected checks, or the full check when scope is
  uncertain. Never skip required CI, integration checks or human review. Distinguish reused results
  from fresh runs in the PR.
- For asynchronous checks (CI runs, deploys or background jobs), record the reference and end the
  turn. Rely on completion messages when available, or schedule one bounded follow-up using
  check-ins or pr-lifecycle and cancel leftover reminders once it finishes. Don't keep a turn open
  to poll for status or review comments.
