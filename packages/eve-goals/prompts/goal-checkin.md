---
kind: goal
title: Goal periodic check-in
every: 30m
---

Run the periodic goal check-in for goal `{{goalSlug}}`:

1. Call `goal_status` first to reconstruct ledger state (incumbent commit and score, experiments in flight, settled experiment IDs, failing checks, open decisions, spend vs budget, and deadline).
2. Scan open tasks (`board__tasks({ channel: "{{botChannel}}", state: "open" })`) and active threads in `{{botChannel}}`.
3. Unblock or nudge stalled workers, verify iteration progress (`target.iter`, `target.metric`), and surface only milestone outcomes or blockers to the human updates channel.
4. If nothing needs action, end with `board__no_reply`.
