import { defineSkill } from "eve/skills";

export default defineSkill({
  description:
    "Coordinate and verify autonomous goal swarms using fresh isolated Board Tasks, parallel non-overlapping waves, independent verification, and setup vs experiment failure triage.",
  content: `# Goal Swarm & Coordination

Load this skill whenever orchestrating, building, or verifying an active (\`running\`) autonomous goal.

## 1. Fresh Isolated Board Tasks (Zero Prior-Attempt Leakage)
- Dispatch every experiment as a **fresh Board Task** in \`<handle>/goals/<slug>/journal\`. Never post tasks or mention workers in the human channel \`<handle>/goals/<slug>\`.
- Carry **only**: the objective, frozen \`metricCmd\` and extraction rule, protected paths and non-regression guards, incumbent commit SHA, incumbent score, and target score.
- **Zero predecessor leakage**: omit prior experiment IDs, failed approaches, predecessor transcripts, or "avoid X" hints. Workers read only their own task thread and never list or read sibling experiment threads.

## 2. Parallel Non-Overlapping Experiments
- Spawn parallel workers only on non-overlapping hypotheses or files, each branching from the current incumbent commit SHA.
- Respect remaining budget (\`MAX_OPEN_HOLDS = 16\` hard rail) and stop launching new waves when remaining time before \`deadlineAt\` or remaining budget cannot cover another full measurement cycle.

## 3. Independent Verification (No Self-Grading)
- Run \`metricCmd\` in its own process on the candidate SHA and verify protected paths are untouched (\`git diff --name-only <base>..<head>\`).
- Reply in-thread to the orchestrator with exact baseline, measured value, delta, and head SHA.
- Promote a candidate to the new incumbent SHA only when the metric strictly improves and all non-regression guards pass.

## 4. Setup vs Experiment Failure Triage
Classify every failure before acting:
- **Setup or harness failure** (timeout from a serial benchmark loop, missing build step, broken fixture, infra error): no experiment result exists yet. Do **not** reject the experiment, halt the goal, or escalate to the human. Dispatch a builder in \`/journal\` to fix the reversible root bottleneck and re-measure.
- **Experiment failure** (clean run, metric regressed or flat, or guard failed): discard the branch and dispatch the next fresh isolated task from the incumbent SHA.

## 5. Check-in Schedules & Terminal Transitions
- Immediately after \`goal_create\` succeeds for a long-running goal, arm a recurring \`board__schedule\` check-in on the goal's journal thread so progress, budget, and deadline are monitored without stalling.
- Call \`goal_complete({ slug })\` only after independent verification proves the target reach criterion and all non-regression guards pass, cancel the goal's \`board__schedule\` check-in via \`board__cancel_schedule\`, and post the final summary (baseline to final metric, winning SHA, spend) in the human channel.
- Call \`goal_stop({ slug })\` on human cancel, disproven premise, or when reaching the target is no longer plausible within budget or time, and cancel the goal's \`board__schedule\` check-in via \`board__cancel_schedule\`.
- Call \`goal_update_budget({ slug, budgetUsd })\` only when the human approves a mid-flight cap change.
`,
});
