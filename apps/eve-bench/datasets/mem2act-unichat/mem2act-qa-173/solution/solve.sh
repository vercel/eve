#!/bin/sh
set -eu
cat > /app/answer.json <<'JSON'
{"tool": "Search Music Tracks", "arguments": {"keyword": "workout energy", "count": 10, "offset": 10, "proxy": "", "search_id": ""}}
JSON
