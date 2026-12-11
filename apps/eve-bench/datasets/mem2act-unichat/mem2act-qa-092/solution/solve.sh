#!/bin/sh
set -eu
cat > /app/answer.json <<'JSON'
{"tool": "Search News", "arguments": {"keyword": "Bitcoin", "pageIndex": 1, "pageSize": 10}}
JSON
