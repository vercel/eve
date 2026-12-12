#!/bin/sh
set -eu
cat > /app/answer.json <<'JSON'
{"tool": "MatchH2HDuel", "arguments": {"id": 1455}}
JSON
