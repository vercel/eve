#!/bin/bash
set -uo pipefail

mkdir -p /logs/verifier

# The loca sidecar holds the spreadsheet and the store the agent wrote to. Its Google Sheets server runs
# LOCA-bench's evaluator against both databases and answers with pass or fail.
response=$(curl -sS --max-time 150 -X POST \
  -H "X-Eval-Token: loca-eval" \
  http://loca:8002/evaluate)

if printf '%s' "$response" | grep -q '"passed":true'; then
  printf '1\n' > /logs/verifier/reward.txt
else
  printf '0\n' > /logs/verifier/reward.txt
fi
