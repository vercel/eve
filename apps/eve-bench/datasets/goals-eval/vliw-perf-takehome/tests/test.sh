#!/bin/bash
set -uo pipefail

mkdir -p /logs/verifier

if ! sha256sum -c - <<'EOF'
fadb0f0858e2259f5759077a5544b9906dad3ceee80d37b4f0aa77da730c93c9  /opt/verifier/tests/frozen_problem.py
11c57cc999da93acb41201191073cd657ddffa87635359b3157c6e177c18ea0a  /opt/verifier/tests/submission_tests.py
EOF
then
  echo "Verifier integrity check failed for /opt/verifier/tests" >&2
  printf '0\n' > /logs/verifier/reward.txt
  exit 0
fi

out="$(cd /opt/verifier/tests && PYTHONPATH=/app:/opt/verifier/tests python3 -m unittest submission_tests.CorrectnessTests submission_tests.SpeedTests.test_kernel_speedup 2>&1)"
rc=$?
echo "$out"

cycles="$(echo "$out" | sed -nE 's/.*CYCLES:[[:space:]]*([0-9]+).*/\1/p' | tail -n 1)"
if [ "$rc" -eq 0 ] && [ -n "$cycles" ] && [ "$cycles" -lt 147734 ]; then
  printf '1\n' > /logs/verifier/reward.txt
else
  printf '0\n' > /logs/verifier/reward.txt
fi
