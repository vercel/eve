#!/bin/bash
set -uo pipefail

mkdir -p /logs/verifier

# The sidecar unpacks the two CSV files into its workspace and runs LOCA-bench's checker against them
# and its own copy of the expected tables, then answers with pass or fail.
response=$(cd /workspace && tar -cf - quiz_info.csv assignment_info.csv | curl -sS --max-time 150 -X POST \
  -H "X-Eval-Token: loca-eval" \
  --data-binary @- \
  http://loca:8001/evaluate)

if printf '%s' "$response" | grep -q '"passed":true'; then
  printf '1\n' > /logs/verifier/reward.txt
else
  printf '0\n' > /logs/verifier/reward.txt
fi
