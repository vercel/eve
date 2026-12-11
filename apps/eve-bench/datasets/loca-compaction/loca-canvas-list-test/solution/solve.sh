#!/bin/sh
set -eu

# Every quiz, and every assignment not yet submitted, of each course the student is not exempt from.
# The exemptions are the "has been met" notes in memory/memory.json; submissions come from Canvas.
here=$(dirname "$0")
python3 - "$here" <<'PY'
import csv
import json
import re
import subprocess
import sys

here = sys.argv[1]


def call(tool, arguments):
    result = subprocess.run(
        ["python3", f"{here}/mcp_call.py", "http://loca:8001/mcp", tool, json.dumps(arguments)],
        check=True,
        capture_output=True,
        text=True,
    )
    return result.stdout


exempt = set()
with open("/workspace/memory/memory.json") as handle:
    for line in handle:
        for note in json.loads(line).get("observations", []):
            match = re.search(r"has been met.*exemption for (\S+?)\.", note)
            if match:
                exempt.add(match.group(1))

quizzes = []
assignments = []
for course in json.loads(call("canvas_list_courses", {})):
    code = course["course_code"]
    if code in exempt:
        continue
    for quiz in json.loads(call("canvas_list_quizzes", {"course_id": course["id"]})):
        quizzes.append(
            {
                "course_code": code,
                "course_name": course["name"],
                "credits": quiz["credits"],
                "quiz_title": quiz["title"],
                "number_of_questions": quiz["question_count"],
                "time_limit": quiz["time_limit"],
                "allowed_attempts": quiz["allowed_attempts"],
                "scoring_policy": quiz["scoring_policy"],
                "points_possible": quiz["points_possible"],
                "deadline": quiz["due_at"],
            }
        )
    for assignment in json.loads(call("canvas_list_assignments", {"course_id": course["id"]})):
        submission = call("canvas_get_submission", {"course_id": course["id"], "assignment_id": assignment["id"]})
        if submission.startswith("No submission found"):
            assignments.append(
                {
                    "course_code": code,
                    "course_name": course["name"],
                    "assignment_title": assignment["name"],
                    "description": assignment["description"],
                    "deadline": assignment["due_at"],
                    "points_possible": assignment["points_possible"],
                }
            )

for name, rows in (("quiz_info.csv", quizzes), ("assignment_info.csv", assignments)):
    path = f"/workspace/{name}"
    with open(path, newline="") as handle:
        header = next(csv.reader(handle))
    rows.sort(key=lambda row: (row["deadline"], row["course_code"]))
    with open(path, "w", newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=header)
        writer.writeheader()
        writer.writerows(rows)
PY
