#!/bin/sh
set -eu
cat > /app/answer.json <<'JSON'
{"tool": "GetStampAnnotation", "arguments": {"annotationId": "456", "folder": "", "name": "Blueprints.pdf", "storage": ""}}
JSON
