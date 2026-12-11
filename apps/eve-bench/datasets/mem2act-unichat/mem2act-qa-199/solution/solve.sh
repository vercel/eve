#!/bin/sh
set -eu
cat > /app/answer.json <<'JSON'
{"tool": "Get Financial Statements", "arguments": {"symbol": "AAPL", "frequency": "annual", "statement_type": "income", "region": "US"}}
JSON
