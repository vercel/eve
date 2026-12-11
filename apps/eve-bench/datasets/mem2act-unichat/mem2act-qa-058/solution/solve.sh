#!/bin/sh
set -eu
cat > /app/answer.json <<'JSON'
{"tool": "Fetch Transactions", "arguments": {"start_block": 0, "end_block": 99999999, "filter_by": "event planning", "sort_by": "timestamp", "order": "desc"}}
JSON
