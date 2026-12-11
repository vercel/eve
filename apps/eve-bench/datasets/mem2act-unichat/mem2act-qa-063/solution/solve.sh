#!/bin/sh
set -eu
cat > /app/answer.json <<'JSON'
{"tool": "Get Minimal Exchange Amount", "arguments": {"flow": "standard", "fromCurrency": "Bitcoin", "fromNetwork": "BTC", "toCurrency": "Ethereum", "toNetwork": "ETH"}}
JSON
