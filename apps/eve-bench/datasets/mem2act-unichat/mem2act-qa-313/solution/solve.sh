#!/bin/sh
set -eu
cat > /app/answer.json <<'JSON'
{"tool": "getVideoDetails", "arguments": {"id": "7lCDEYXw3mM"}}
JSON
