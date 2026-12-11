#!/bin/sh
set -eu
cat > /app/answer.json <<'JSON'
{"tool": "getSocialSupport", "arguments": {"location": "city councils"}}
JSON
