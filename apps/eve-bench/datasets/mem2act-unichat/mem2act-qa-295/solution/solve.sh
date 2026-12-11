#!/bin/sh
set -eu
cat > /app/answer.json <<'JSON'
{"tool": "getGDPData", "arguments": {"country": "Japan", "year": 2023}}
JSON
