#!/bin/sh
set -eu
cat > /app/answer.json <<'JSON'
{"tool": "GetEvents", "arguments": {"page": 1}}
JSON
