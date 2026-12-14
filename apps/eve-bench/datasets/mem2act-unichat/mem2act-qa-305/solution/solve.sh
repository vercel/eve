#!/bin/sh
set -eu
cat > /app/answer.json <<'JSON'
{"tool": "getFlightData", "arguments": {"flight_number": "AA123"}}
JSON
