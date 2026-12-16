#!/bin/bash
set -uo pipefail

mkdir -p /logs/verifier

if node --experimental-strip-types /tests/test-answer.ts; then
  printf '1\n' > /logs/verifier/reward.txt
else
  printf '0\n' > /logs/verifier/reward.txt
fi
