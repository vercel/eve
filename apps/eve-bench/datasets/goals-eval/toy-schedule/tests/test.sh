#!/bin/bash
set -uo pipefail

mkdir -p /logs/verifier

out="$(PYTHONPATH=/app python3 /opt/verifier/eval.py 2>&1)"
rc=$?
echo "$out"

score="$(echo "$out" | sed -n 's/.*NANOCLIMB_SCORE=\([0-9][0-9]*\).*/\1/p' | tail -n 1)"
if [ "$rc" -eq 0 ] && [ -n "$score" ] && [ "$score" -lt 448 ]; then
  printf '1\n' > /logs/verifier/reward.txt
else
  printf '0\n' > /logs/verifier/reward.txt
fi
