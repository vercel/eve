#!/bin/sh
set -eu
cat > /app/answer.json <<'JSON'
{"tool": "findNearestGasStation", "arguments": {"location": "San Ramon"}}
JSON
