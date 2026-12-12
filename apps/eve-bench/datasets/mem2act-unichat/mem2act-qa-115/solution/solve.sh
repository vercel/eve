#!/bin/sh
set -eu
cat > /app/answer.json <<'JSON'
{"tool": "Get Definitions", "arguments": {"mot": "cell"}}
JSON
