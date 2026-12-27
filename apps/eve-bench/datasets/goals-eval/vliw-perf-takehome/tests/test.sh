#!/bin/bash
set -uo pipefail

mkdir -p /logs/verifier

out="$(cd /opt/verifier/tests && PYTHONPATH=/app:/opt/verifier/tests python3 -m unittest submission_tests.CorrectnessTests submission_tests.SpeedTests.test_kernel_speedup 2>&1)"
rc=$?
echo "$out"

cycles="$(echo "$out" | sed -nE 's/.*CYCLES:[[:space:]]*([0-9]+).*/\1/p' | tail -n 1)"
if [ "$rc" -eq 0 ] && [ -n "$cycles" ] && [ "$cycles" -lt 147734 ]; then
  printf '1\n' > /logs/verifier/reward.txt
else
  printf '0\n' > /logs/verifier/reward.txt
fi
