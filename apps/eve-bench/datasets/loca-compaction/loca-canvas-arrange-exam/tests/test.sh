#!/bin/bash
set -uo pipefail

mkdir -p /logs/verifier

# The sidecar writes the posted exam_schedule.xlsx into its workspace and runs LOCA-bench's checker
# against it and its own copy of the expected table, then answers with pass or fail.
response=$(curl -sS --max-time 150 -X POST \
  -H "X-Eval-Token: loca-eval" \
  --data-binary @/workspace/exam_schedule.xlsx \
  http://loca:8001/evaluate)

if printf '%s' "$response" | grep -q '"passed":true'; then
  printf '1\n' > /logs/verifier/reward.txt
else
  printf '0\n' > /logs/verifier/reward.txt
fi
