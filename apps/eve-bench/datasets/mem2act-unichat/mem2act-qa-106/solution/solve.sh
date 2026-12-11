#!/bin/sh
set -eu
cat > /app/answer.json <<'JSON'
{"tool": "Calculate Distance", "arguments": {"lat1": null, "lon1": null, "lat2": null, "lon2": null, "unit": "km"}}
JSON
