#!/bin/sh
set -eu
cat > /app/answer.json <<'JSON'
{"tool": "material_thermal_conductivity", "arguments": {"material_composition": [{"element": "Cu", "percentage": 100.0}]}}
JSON
