#!/bin/sh
set -eu
cat > /app/answer.json <<'JSON'
{"tool": "Get Player Statistics", "arguments": {"PlayerName": "Lionel Messi"}}
JSON
