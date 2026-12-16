#!/bin/bash
set -uo pipefail

mkdir -p /logs/verifier

# LOCA-bench's evaluator (main.py unmodified; check_local.py counts every missing year and cell as a miss) compares growth_rate.xlsx with the
# ground truth generated for this task.
if python3 /tests/main.py --agent_workspace /workspace --groundtruth_workspace /tests/groundtruth_workspace; then
  printf '1\n' > /logs/verifier/reward.txt
else
  printf '0\n' > /logs/verifier/reward.txt
fi
