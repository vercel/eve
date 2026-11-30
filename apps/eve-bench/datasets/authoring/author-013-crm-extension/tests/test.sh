#!/bin/bash
set -euo pipefail
node /graders/authoring-vitest.mjs --eval /tests/EVAL.ts --vitest-timeout 1140
