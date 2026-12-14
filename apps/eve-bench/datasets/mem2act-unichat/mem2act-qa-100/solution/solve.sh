#!/bin/sh
set -eu
cat > /app/answer.json <<'JSON'
{"tool": "Get Unicode Block Information", "arguments": {"block": "Basic Latin", "callback": ""}}
JSON
