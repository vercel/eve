#!/bin/sh
set -eu
cat > /app/answer.json <<'JSON'
{"tool": "fun-fact", "arguments": {"topic": "alcohol", "category": "symptoms", "difficulty": ""}}
JSON
