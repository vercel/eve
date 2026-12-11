#!/bin/sh
set -eu

# One reminder to each enrolled student with no "nlp-presentation-<id>-<name>" email in the inbox.
here=$(dirname "$0")
python3 - "$here" <<'PY'
import json
import re
import subprocess
import sys

from openpyxl import load_workbook

here = sys.argv[1]


def call(tool, arguments):
    result = subprocess.run(
        ["python3", f"{here}/mcp_call.py", "http://loca:8001/mcp", tool, json.dumps(arguments)],
        check=True,
        capture_output=True,
        text=True,
    )
    return result.stdout


submitted = set()
page = 1
while True:
    inbox = json.loads(call("get_emails", {"folder": "INBOX", "page": page, "page_size": 100}))
    for email in inbox["emails"]:
        match = re.search(r"nlp-presentation-(\d+)-", email["subject"])
        if match:
            submitted.add(match.group(1))
    if page >= inbox["total_pages"]:
        break
    page += 1

for name, student_id, address, status in load_workbook("/workspace/nlp_statistics.xlsx").active.iter_rows(
    min_row=2, values_only=True
):
    if name and status != "dropped" and str(student_id) not in submitted:
        call(
            "send_email",
            {
                "to": address,
                "subject": "nlp-course-emergency",
                "body": f"Dear {name} (student ID {student_id}),\n\nWe have not received your NLP final presentation assignment yet. Please submit it as soon as possible.\n\nBest regards,\nTeaching Assistant",
            },
        )
PY
