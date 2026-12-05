#!/bin/sh
set -eu
cat > /app/answer.json <<'JSON'
{"tool": "Get Track Lyrics", "arguments": {"id": "123abc"}}
JSON
