---
name: reproduce-bug
description: "Handle a bug report: check earlier work, reproduce the failure, and verify the fix. Use when a thread reports something broken."
---

# Reproduce, then fix

1. **Check earlier work.** Search issues and PRs, including closed ones, for the symptom or
   error. Check earlier threads if you have access. Compare the behavior and code path, not
   just the titles. If a PR already covers the bug, link it, explain the match, and stop.
2. **Reproduce on the default branch.** Before changing product code, run the smallest test
   that should pass and watch it fail for the reported reason. A plausible diagnosis isn't
   proof. Where a test can't capture the behavior, repeat the steps yourself and record what
   you observed.
3. **If you can't confirm the bug, don't open a PR.** Distinguish these outcomes:
   - The steps ran but the bug didn't appear: say what you tried and on which revision.
   - The steps couldn't run: name the blocker, not a conclusion about the bug.
   - The behavior might be intentional: explain the choice and ask what should happen.
4. **Fix the cause.** Keep the change on the affected code path. Run the same test or steps
   again without weakening the expected result, then run the relevant surrounding tests.
5. **Hand it off.** Include the regression test with the fix. Follow the open-pr skill for
   the description and use the publishing method authorized for this task. Report the PR link
   and what you verified in the thread. A proposed fix isn't a shipped fix.

Follow the pr-lifecycle skill when you have permission to schedule check-ins.
