---
name: pr-shepherd
description: Takes a finished eve branch from review to merge. Opens the PR early, runs fresh-context review and simplification subagents, fixes critical findings and applies simplifications, addresses, replies to, and resolves review comments, pushes, monitors CI (rerunning flaky jobs or fixing real failures), then squash-merges or enables auto-merge. Follow only when the user explicitly asks to shepherd, babysit, land, or merge a PR, or to "get a PR green". Do not start it on your own after finishing an implementation or when only asked to open a PR.
metadata:
  internal: true
---

# PR shepherd

Start after the first implementation is complete and checked locally. Finish
when the PR has no unresolved review threads, no unanswered comments, and green
CI on the latest head commit, and it is merged or set to auto-merge.

Open the PR first. Review bots and teammates comment while the rest of the work
runs, so an early PR gets more feedback in each round.

## 1. Open the PR

1. Make sure the branch is committed with `git commit -s` and that commits are
   signed (see [`AGENTS.md`](../../../AGENTS.md)). Add a changeset only if the
   change alters user-visible behavior, performance, or public API of a
   published package—not for pure refactors or unpublished internal surfaces.
2. Run the fast checks from `AGENTS.md`: `pnpm fmt`, `pnpm lint`,
   `pnpm typecheck`, plus the narrowest relevant unit tests.
3. Push the branch, then open the PR. Use the
   [`gh-pr-description`](../gh-pr-description/SKILL.md) skill for the body and
   pass it with `--body-file`. Open it ready for review, not as a draft, unless
   the user asks for a draft.
4. Record the PR number. Every later step uses it.

If a PR already exists for the branch (`gh pr view --json number,url`), reuse it.

## 2. Fresh-context review and simplification

Spawn two read-only subagents in parallel, each with no conversation history.
Give them the PR number and branch, not your reasoning. Fresh eyes catch both
bugs the author explains away and bolted-on complexity from iterating on the
branch.

1. **Correctness reviewer**:

   > Review PR #<n> in this repository (`gh pr view <n>`, `gh pr diff <n>`).
   > Read `AGENTS.md` first and apply its coding, security, testing, docs, and
   > changeset rules. Read surrounding code as needed to verify behavior. Do
   > not edit files. Report findings ordered by severity (critical, important,
   > minor). For each finding, give the file and line, the concrete failure or
   > risk, and a suggested fix. Say plainly when you find nothing critical.

2. **Simplifier** (delegates to [`pr-simplify`](../pr-simplify/SKILL.md)):

   > Follow `.agents/skills/pr-simplify/SKILL.md` in report-only mode for PR
   > #<n> in this repository. Read `AGENTS.md` and surrounding code as needed
   > to verify callers and existing utilities. Do not edit files. Return the
   > structured simplification report.

While both subagents run, you can already collect PR comments (step 3).

Triage findings from both subagents together against the code before you edit,
so you do not patch a bug inside a duplicated or dead path you are about to
collapse or delete, and do not simplify away a guard needed for a correctness
finding.

- **Correctness**:
  - Fix: correctness bugs, races, security or data-loss risks, broken public
    behavior or docs, missing tests for changed behavior, a missing changeset
    for user-visible published changes, and invariant violations.
  - Skip: style nits and scope creep.
- **Simplification**: apply the triage bar in
  [`pr-simplify`](../pr-simplify/SKILL.md#triage)—this is a line-reduction
  pass, so production simplifications must reduce production LOC; apply
  verified dead-code removals, canonical path unifications, simpler internal
  designs that preserve all outcomes, and removal or consolidation of low-value
  tests; skip changes that grow production LOC, style nits, leaky abstractions,
  and unrelated refactors; ask the user before changing public APIs or semver
  boundaries.

Mention notable skipped items from either pass in the final report.

## 3. Address PR comments

Collect all feedback.

Unresolved inline review threads, with the IDs you need to reply and resolve:

```sh
gh api graphql -F owner='{owner}' -F repo='{repo}' -F number=<n> -f query='
query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      reviewThreads(first: 100) {
        nodes {
          id isResolved isOutdated path line
          comments(first: 50) { nodes { author { login } body url } }
        }
      }
    }
  }
}' --jq '.data.repository.pullRequest.reviewThreads.nodes[] | select(.isResolved | not)'
```

Top-level comments and review summaries (these cannot be resolved):

```sh
gh pr view <n> --json comments,reviews \
  --jq '.comments[], .reviews[] | select(.body != "") | {author: .author.login, body}'
```

Expect two review bots:

- `roboeve[bot]` reviews once, on the commit that opened the PR, usually within
  2–15 minutes. It does not review later pushes.
- Vercel Agent Review (`vercel[bot]`) runs as a check on every push and can post
  new threads on later commits. It re-checks its own threads after a fix and
  resolves them itself, so skip threads it already resolved.

Ignore informational bot posts such as Vercel deployment and bundle analysis
comments, unless they report a problem this PR caused.

For each thread, decide: fix, decline with a reason, or defer to a follow-up.
Apply the same triage bar as step 2. Bot suggestions get the same scrutiny as
human ones; confirm the problem is real before you change code. If a comment
needs a product or design decision only the user can make, ask the user.

## 4. Commit, push, reply, resolve

1. Combine the fixes and accepted simplifications for this round. Resolve the
   PR's base branch (`gh pr view <n> --json baseRefName --jq .baseRefName`,
   default `main`) and run `git fetch origin <base>` before inspecting local
   diffs against `origin/<base>`.
   - **Post-fix simplification gate (at most once per round):** If fixes in this
     round (correctness, security, CI, or review comments—excluding Step 2's
     accepted simplifications and excluding lockfiles, snapshots, generated
     artifacts, and binary files) add more than ~100 net production LOC, more
     than ~150 net test LOC (counting shared test helpers under `src/testing/**`
     as test LOC), or duplicated test harnesses, run one fresh-context
     `pr-simplify` pass in report-only mode against the local working-tree diff
     and apply accepted reductions. Give the subagent the same local-diff rules
     as the correctness check below (read
     `git diff "$(git merge-base origin/<base> HEAD)"` plus untracked files from
     `git status --short -uall`, and use `gh pr view <n>` only for context—not
     `gh pr diff <n>` or the GitHub PR files API).
   - Rerun the fast checks and the narrowest tests that cover the changed paths.
   - **Post-simplification correctness check:** If any accepted simplification
     (from step 2 or the gate above) substantially reshaped implementation logic
     (beyond dead-code removal or minor deduplication), run one fresh-context
     correctness review against the local working-tree diff before committing
     and pushing—tell the subagent to read
     `git diff "$(git merge-base origin/<base> HEAD)"` plus untracked files from
     `git status --short -uall` (and `gh pr view <n>` for context), not
     `gh pr diff <n>`, since both the remote PR head and `roboeve[bot]` only saw
     the pre-simplification code. If that review yields further fixes, rerun
     fast checks and tests before committing (do not loop back into another
     simplifier pass in the same round).
2. Commit with `git commit -s` and push. Add new commits instead of amending or
   force-pushing, so reply SHAs stay valid. PRs are squash-merged and `main`
   does not require branches to be up to date, so do not rebase only to catch
   up. If `gh pr view <n> --json mergeable` reports `CONFLICTING`, run
   `git fetch origin <base>` and merge `origin/<base>` into the branch with
   `git merge --signoff origin/<base>`. Rebase or force-push only when the user
   asks or to repair signing or DCO.
3. If the fixes or simplifications changed behavior or architecture that the PR
   body describes, update the body with `gh-pr-description`.
4. Reply in each thread after the fix is on the remote. Keep replies short and
   specific, in the style already used on eve PRs:
   - `Fixed in <sha>. <What changed, in one or two sentences.>`
   - `Not changing this: <reason grounded in the code or a repo rule>.`
   - `Agreed, this is a real gap. Tracking it in a follow-up: <scope>.`

   Reply by thread ID. The REST replies endpoint accepts only a thread's first
   comment, so it fails on later rounds.

   ```sh
   gh api graphql -f id='<thread id>' -f body='Fixed in abc1234. ...' -f query='
   mutation($id: ID!, $body: String!) { addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $id, body: $body }) { comment { url } } }'
   ```

5. Resolve threads that are fixed and pushed. Also resolve bot threads that
   you declined or deferred, after you reply. Leave declined or deferred human
   threads open, so the reviewer can accept the reason before merge, and list
   them in the final report.

   ```sh
   gh api graphql -f id='<thread id>' -f query='
   mutation($id: ID!) { resolveReviewThread(input: { threadId: $id }) { thread { isResolved } } }'
   ```

6. Answer top-level comments that ask for a change or a question with
   `gh pr comment <n> --body-file <file>`.

## 5. Monitor CI

Wait for checks on the new head commit. It can take a minute for them to
register after a push.

```sh
gh pr checks <n> --watch --interval 60
```

If your shell cannot block that long, poll `gh pr checks <n>` on an interval.
A full round takes about 10–15 minutes, and `test-scenario` and the e2e shards
finish last. `gh pr checks <n> --required` shows only the checks that block
merge. Advisory checks such as Bundle Analysis and the eve-code benchmark
should still pass, but they come second to required checks.

For each failure, find the real error before you act. Integration tests log
many expected errors, so the first `Error:` lines in a failed log are usually
noise. Look for the vitest summary instead:

```sh
gh run view <run-id> --log-failed | grep -aE 'Failed Tests|FAIL |Test Files|Unhandled'
```

If every test passed but the job still failed, read the end of the log for a
teardown error, hang, or timeout.

Classify the failure:

- Real: the failure relates to the diff or reproduces locally with the tier
  config from `AGENTS.md`. Fix it, then go back to step 4.
- Already failing on `main`: the same job fails the same way on recent `main`
  runs (`gh run list --branch main --workflow <file> --limit 10`). A rerun
  cannot pass, and the fix does not belong in this PR. Do not rerun it; report
  it to the user as unrelated.
- Flaky: the failure does not relate to the diff, and it shows timeouts,
  network, provider, or deploy errors. Most flakes come from `test-integration`
  on either OS, `test-scenario`, and `e2e-vercel` fixture deploys. `e2e-local`
  uses live models, so it can also vary between runs.

Rerun only the failed jobs of a flaky failure. GitHub refuses a rerun while any
job in that workflow run is still in progress, so wait for the run to finish:

```sh
gh run rerun <run-id> --failed
```

Rerun a flaky job at most twice per head commit. If it still fails the same way,
treat it as real, or report it to the user with the failing test names. Do not
run whole integration, scenario, or e2e tiers locally. Scope local runs to the
failing file and test name.

## 6. Loop until done

After each push, return to step 3. Teammates may comment at any time, and
Vercel Agent Review reviews each new commit. Skip re-running the simplifier on
small targeted CI or comment fixes below the step 4.1 thresholds; re-run it
against the local working-tree diff whenever follow-up rounds cross them. Stop
when all of these are true for the latest head commit:

- All checks are green, including the Vercel Agent Review check, or the only
  failures are documented as unrelated and the user knows about them.
- There are no unresolved review threads, except ones that wait on a human
  decision.
- No new comments arrived since your last pass.
- Any cumulative non-merge follow-up commits added since the last
  simplification pass stay below the step 4.1 thresholds (checked after
  `git fetch origin <base>` with
  `git diff --numstat "$(git merge-base origin/<base> HEAD)"..HEAD` and
  `git log --first-parent --no-merges --numstat`). If follow-up rounds grew
  past the thresholds, run one final `pr-simplify` pass on the branch: if it
  yields no accepted reductions, stop and proceed to step 7; if it yields
  reductions, apply them through step 4 (verify, commit, push) and return to
  step 3/5 before merging.

## 7. Merge

When step 6 is done, merge the PR, unless the user asked you not to merge. Check
the review state and whether auto-merge is already on:

```sh
gh pr view <n> --json reviewDecision,mergeStateStatus,autoMergeRequest,headRefOid
```

PRs to `main` are squash-merged. GitHub uses the PR title as the commit subject
and leaves the body blank, so pass the DCO sign-off as the body. Pin the head
commit so a push that arrives after your last check cannot merge unseen.

- `APPROVED`, with green required checks: squash-merge now.

  ```sh
  gh pr merge <n> --squash --match-head-commit <headRefOid> \
    --body "Signed-off-by: $(git config user.name) <$(git config user.email)>"
  ```

- `REVIEW_REQUIRED`: enable auto-merge, so GitHub merges once a code owner
  approves. Skip this when `autoMergeRequest` is already set.

  ```sh
  gh pr merge <n> --squash --auto --match-head-commit <headRefOid> \
    --body "Signed-off-by: $(git config user.name) <$(git config user.email)>"
  ```

- `CHANGES_REQUESTED`: do not merge or enable auto-merge. Report the review to
  the user.

Do not pass `--delete-branch`. GitHub deletes the remote branch after the
merge, and the local cleanup can fail in a worktree. Confirm the result with
`gh pr view <n> --json state,mergedAt,autoMergeRequest`.

## Final report

Give the user the PR URL and a short account of the work:

- Correctness findings you fixed, and notable ones you skipped and why.
- Simplifications you applied (design simplifications, unified paths, removed
  dead code, and pruned low-value tests or consolidated test harnesses), with
  both the simplification pass(es)' net production vs test LOC delta and the
  total `git diff --numstat "$(git merge-base origin/<base> HEAD)"..HEAD`
  production, test, and docs LOC breakdown (never report only a single pass's
  delta without whole-PR size), plus notable skipped or deferred items and why.
- Comments you addressed, declined, or deferred, plus threads still open.
- CI status on the head SHA, flaky reruns with job names, and real failures
  you fixed.
- Merge state: merged with the squash commit SHA, auto-merge enabled and waiting
  on approval, or not merged and why.
