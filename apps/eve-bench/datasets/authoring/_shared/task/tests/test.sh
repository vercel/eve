#!/bin/bash
set -euo pipefail

args=(--require-scripts typecheck,build --vitest-timeout 180 --script-timeout 180)
if [[ -f /tests/vitest.args ]]; then
  mapfile -t args < /tests/vitest.args
fi
exec node /graders/authoring-vitest.mjs --eval /tests/EVAL.ts "${args[@]}"
