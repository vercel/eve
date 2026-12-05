#!/bin/bash
set -uo pipefail

mkdir -p /logs/verifier

# The sidecar runs LOCA-bench's evaluator against the Snowflake database and the mailboxes the
# agent wrote to, and answers with pass or fail.
response=$(curl -sS --max-time 150 -X POST \
  -H "X-Eval-Token: loca-eval" \
  http://loca:8000/evaluate)

if printf '%s' "$response" | grep -q '"passed":true'; then
  printf '1\n' > /logs/verifier/reward.txt
else
  printf '0\n' > /logs/verifier/reward.txt
fi
