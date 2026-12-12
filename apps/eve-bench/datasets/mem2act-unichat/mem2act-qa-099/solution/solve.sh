#!/bin/sh
set -eu
cat > /app/answer.json <<'JSON'
{"tool": "Health Check", "arguments": {"systemId": "HR789"}}
JSON
