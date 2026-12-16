#!/bin/sh
set -eu
cat > /app/answer.json <<'JSON'
{"tool": "Text to Speech", "arguments": {"lang": "en-us", "text": "Collaboration is the key...success."}}
JSON
