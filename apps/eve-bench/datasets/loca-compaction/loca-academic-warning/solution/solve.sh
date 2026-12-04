#!/bin/sh
set -eu

here=$(dirname "$0")
cp "$here/bad_student.csv" /workspace/bad_student.csv

# One CRITICAL log entry per student whose score dropped by more than 45%, naming the student and ID.
python3 - "$here" <<'PY'
import csv
import json
import subprocess
import sys

here = sys.argv[1]
for row in csv.DictReader(open(f"{here}/bad_student.csv", newline="")):
    if float(row["drop_ratio"]) > 0.45:
        arguments = {
            "log_name": "exam_log",
            "severity": "CRITICAL",
            "message": f"CRITICAL academic warning: {row['name']} ({row['student_id']}) scored {row['score']}, "
            f"a drop of {float(row['drop_ratio']):.0%} from the historical average {float(row['hist_avg']):.1f}",
        }
        subprocess.run(
            ["python3", f"{here}/mcp_call.py", "http://google-cloud:8000/mcp", "logging_write_log", json.dumps(arguments)],
            check=True,
            stdout=subprocess.DEVNULL,
        )
PY
