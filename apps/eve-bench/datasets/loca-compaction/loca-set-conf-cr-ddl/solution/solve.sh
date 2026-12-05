#!/bin/sh
set -eu

# One calendar event per target conference, 3 hours before its camera-ready deadline.
here=$(dirname "$0")
python3 - "$here" <<'PY'
import json
import subprocess
import sys

here = sys.argv[1]
for event in json.load(open(f"{here}/reminders.json")):
    subprocess.run(
        ["python3", f"{here}/mcp_call.py", "http://calendar:8000/mcp", "create_event", json.dumps(event)],
        check=True,
        stdout=subprocess.DEVNULL,
    )
PY
