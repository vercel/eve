---
name: validate-work
description: "Validate parallel changes and benchmark attempts. Use when the base moves, a job finishes or a worker wants to reuse earlier evidence."
---

# Check what changed before repeating expensive work

Keep the agreed evaluator and guardrails independent of the patch. Compare baseline and candidate
under the same conditions. Check the work didn't just move elsewhere: faster CI with fewer tests
isn't a win. For noisy measurements, repeat within budget and report the spread.

Record one compact receipt per check in the work thread (`vb reply <root> "<receipt>" --no-sync`).
Never include credentials, raw logs or sensitive environment values.

```text
check: <command, arguments and evaluator version>
revision: <base SHA> -> <tested tree ID or immutable candidate SHA>
inputs: <paths and content hashes, dependency closure, lockfile, config, fixtures>
environment: <toolchain, runtime, cache mode>
result: <exit status, baseline vs candidate with units, guardrails, job ID and evidence URL>
```

- Verify the source job or harness output. A label, model summary or another worker's claim of
  success isn't proof. Include uncommitted and generated inputs or mark the result non-reusable.
- After a rebase or push, compare the tested and current trees, not just commit IDs. For example,
  `git diff --name-status <tested-tree> <current-tree>` also reveals additions and deletions.
  A docs-only change can leave a scoped parser test valid; a changed dependency or test config may not.
- Reuse a passing local check only if all relevant inputs, command and environment are demonstrably
  identical. Otherwise rerun affected checks, or the full check if scope is unknown. Never skip required
  CI, per-commit approvals or integration checks. Distinguish reused evidence from fresh runs in the PR.
- For asynchronous checks, save the run or PR reference and return control. Use completion messages
  when available; otherwise follow check-ins or pr-lifecycle for one bounded schedule. Cancel
  redundant reminders when the result arrives. Don't keep a model active in a polling loop waiting
  for CI or review comments.
