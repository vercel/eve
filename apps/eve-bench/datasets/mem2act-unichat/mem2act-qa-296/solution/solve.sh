#!/bin/sh
set -eu
cat > /app/answer.json <<'JSON'
{"tool": "states", "arguments": {"states": "NY"}}
JSON
