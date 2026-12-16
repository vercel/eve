#!/bin/sh
set -eu
cat > /app/answer.json <<'JSON'
{"tool": "getStandingsByType", "arguments": {"type": "byDivision"}}
JSON
