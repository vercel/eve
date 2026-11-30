#!/bin/bash
set -euo pipefail
node /graders/authoring-vitest.mjs --eval /tests/EVAL.ts --require-scripts typecheck,build --vitest-timeout 180 --script-timeout 180
