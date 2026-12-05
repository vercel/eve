#!/bin/bash
set -uo pipefail

mkdir -p /logs/verifier

# The google-sheet sidecar holds the spreadsheets the agent created. It runs
# LOCA-bench's evaluator against that database and the posted nhl_b2b_analysis.csv, and answers
# with pass or fail.
response=$(curl -sS --max-time 150 -X POST \
  -H "X-Eval-Token: loca-eval" \
  --data-binary @/workspace/nhl_b2b_analysis.csv \
  http://google-sheet:8000/evaluate)

if printf '%s' "$response" | grep -q '"passed":true'; then
  printf '1\n' > /logs/verifier/reward.txt
else
  printf '0\n' > /logs/verifier/reward.txt
fi
