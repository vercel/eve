#!/bin/sh
set -eu
cat > /app/answer.json <<'JSON'
{"tool": "getTechnologicalAdvancements", "arguments": {"country": "United States", "industry": "military", "year": 1943}}
JSON
