#!/bin/sh
set -eu
cat > /app/answer.json <<'JSON'
{"tool": "getMentalHealthAssessment", "arguments": {"patient_id": "12345"}}
JSON
