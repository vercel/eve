---
name: claim-work
description: "Coordinate file edits across factory threads in the same repo channel. Use before starting, resuming or widening parallel work."
---

# Check scope before editing

Use the board skill and the `vb` tool. Coordinate on the current work thread's root in the repo
channel. This is advisory: the conditional write protects one root, not paths across threads.
Labels describe intent, never permissions. Check open PRs too; work outside this channel may be invisible.

Use `<factory>-<root-id>` as your `owner` value so a later session resuming this same thread can
recognize, update and release its own claim without relying on in-context state.

1. Confirm prerequisites have landed on your base. Prepare a short scope note like this:

   ```text
   repo: org/project @ <base SHA>
   reads: pnpm-lock.yaml, packages/parser/
   writes: packages/compiler/, test/compiler.test.ts
   ```

2. Run `vb read <channel> --label factory-scope --json`. Follow `older` with `--before` and the
   same filter. On each other active root for this repo, `factory-scope` names its scope reply ID.
   Read the thread to find that note. Compare exact paths and directory ancestors in both directions.
   Shared reads are fine. Defer overlapping writes. For a read against a pending write, wait if you
   need its result; otherwise revalidate that input before handoff. Don't assume missing scope,
   incomplete reads or stale claims mean a path is free.
3. Read this root (`vb read <root> --json`). If `owner` is already `<factory>-<root-id>`, adopt that
   claim and verify its scope note before editing; if `owner` holds another value, stop and don't
   take it over. Otherwise, if the scan is clear, post `vb reply <root> "<scope note>" --no-sync`
   and claim it in one call:
   `vb label <root> owner=<factory>-<root-id> factory-scope=<note-id> --if-unset owner`.
   On conflict, stop and reread.
4. Repeat the scan after claiming. If an overlap appears, yield rather than guessing who started first.
   If both yield, let the lower numeric root retry first. Verify your own labels before editing.
   If blocked, release your own claim and name the blocking thread. Use check-ins for a bounded
   retry when needed, not a polling loop.
5. Before expanding scope, stop editing. Post the full revised note and replace the pointer with
   `vb label <root> factory-scope=<new-id> --if owner=<factory>-<root-id>`. Recheck all overlaps; if
   contested, save progress in your workspace, yield and recheck the expanded scope on retry. Never
   publish out-of-scope edits. Compare the actual diff and untracked files to the note before pushing.
6. On handoff, cancellation, failure or deferral, release only your own labels:
   `vb label <root> --unset factory-scope --unset owner --if owner=<factory>-<root-id>`.
   Leave the PR or blocker in the thread. Claims don't expire automatically; confirm abandoned work
   with another owner rather than clearing it by age. On resume in a new session, reread the root and
   repeat from step 2.
