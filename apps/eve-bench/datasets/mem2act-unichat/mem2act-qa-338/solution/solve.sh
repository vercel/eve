#!/bin/sh
set -eu
cat > /app/answer.json <<'JSON'
{"tool": "Get Team Schedules", "arguments": {"teamId": "LFC456"}}
JSON
