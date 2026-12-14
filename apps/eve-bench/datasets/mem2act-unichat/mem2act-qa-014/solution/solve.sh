#!/bin/sh
set -eu
cat > /app/answer.json <<'JSON'
{"tool": "Get Requesting User Teams", "arguments": {"user_id": "12345"}}
JSON
