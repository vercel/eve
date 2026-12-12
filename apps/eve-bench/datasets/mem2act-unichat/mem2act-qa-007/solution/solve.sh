#!/bin/sh
set -eu
cat > /app/answer.json <<'JSON'
{"tool": "business_travel_planner", "arguments": {"departure_date": "04/15/2024", "destination": "Barcelona", "return_date": "04/20/2024", "preferences": []}}
JSON
