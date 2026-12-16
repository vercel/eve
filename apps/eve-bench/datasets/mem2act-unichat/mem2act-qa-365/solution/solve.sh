#!/bin/sh
set -eu
cat > /app/answer.json <<'JSON'
{"tool": "Zodiac Sign Information", "arguments": {"sign": "aquarius"}}
JSON
