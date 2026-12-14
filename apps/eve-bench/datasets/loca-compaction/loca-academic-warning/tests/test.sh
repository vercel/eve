#!/bin/bash
set -uo pipefail

mkdir -p /logs/verifier

# The google-cloud sidecar holds the database the agent wrote its log entries to. It runs
# LOCA-bench's evaluator against that database and the posted bad_student.csv, and answers
# with pass or fail.
response=$(curl -sS --max-time 150 -X POST \
  -H "X-Eval-Token: loca-eval" \
  --data-binary @/workspace/bad_student.csv \
  http://google-cloud:8000/evaluate)

if printf '%s' "$response" | grep -q '"passed":true'; then
  printf '1\n' > /logs/verifier/reward.txt
else
  printf '0\n' > /logs/verifier/reward.txt
fi
