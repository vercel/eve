#!/bin/sh
set -eu
cat > /app/answer.json <<'JSON'
{"tool": "Get Instagram User Information", "arguments": {"username": "travelwithus"}}
JSON
