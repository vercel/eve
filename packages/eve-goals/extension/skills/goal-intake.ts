import { defineSkill } from "eve/skills";

export default defineSkill({
  description:
    "Interview the user for agreed reach criteria, running period, and budget before starting an autonomous goal with goal_create.",
  content: `# Goal Intake & Interview

Load this skill whenever a user asks to start an autonomous goal, before calling \`goal_create\`.

## Required Agreed Contract (Never Guess)
Before calling \`goal_create\`, confirm all four items with the user:
1. **Reach criteria**: primary metric name, unit, direction (\`min\` or \`max\`), exact runnable \`metricCmd\` plus extraction rule (for example a JSON pointer like \`/bytes\` or a stdout number), target threshold, and non-regression guards or protected paths (such as \`measure.sh\` or test suites) that workers must not weaken.
2. **Running period**: \`timeoutSec\` (default \`3600\`, maximum \`1_209_600\` / 14 days), which sets the hard \`deadlineAt\` rail.
3. **Budget**: \`budgetUsd\` (> 0 hard spend cap) and whether mid-flight cap increases require user sign-off.
4. **Scope**: target \`repo\` and branch (if code-backed) and a deterministic \`startKey\`.

## Concise Interview Protocol
1. Read the user's request and inspect the repository first so you never ask for facts that are already present.
2. If any required item is missing, ask **one batched, concise message** covering only the gaps, with recommended defaults so the user can approve in a single reply.
3. Once agreed, echo the locked contract in 3 to 5 lines and call \`goal_create\`.
`,
});
