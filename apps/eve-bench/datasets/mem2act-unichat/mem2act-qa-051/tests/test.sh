#!/bin/bash
set -uo pipefail

mkdir -p /logs/verifier

if node /tests/check.mjs /app/answer.json /tests/expected.json; then
  printf '1\n' > /logs/verifier/reward.txt
else
  printf '0\n' > /logs/verifier/reward.txt
fi
