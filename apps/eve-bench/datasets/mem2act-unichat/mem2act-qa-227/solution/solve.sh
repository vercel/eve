#!/bin/sh
set -eu
cat > /app/answer.json <<'JSON'
{"tool": "Get Stock Insider Holders", "arguments": {"stock": "AAPL"}}
JSON
