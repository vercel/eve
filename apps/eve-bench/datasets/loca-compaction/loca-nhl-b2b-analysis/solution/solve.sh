#!/bin/sh
set -eu

here=$(dirname "$0")
cp "$here/nhl_b2b_analysis.csv" /workspace/nhl_b2b_analysis.csv

# The same table goes into a new spreadsheet named nhl_b2b_analysis.
python3 - "$here" <<'PY'
import csv
import json
import subprocess
import sys

here = sys.argv[1]
url = "http://google-sheet:8000/mcp"


def call(tool, arguments):
    out = subprocess.run(
        ["python3", f"{here}/mcp_call.py", url, tool, json.dumps(arguments)],
        check=True,
        capture_output=True,
        text=True,
    ).stdout
    return json.loads(out)


rows = [
    [row[0], *[int(value) for value in row[1:]]] if index else row
    for index, row in enumerate(csv.reader(open(f"{here}/nhl_b2b_analysis.csv", newline="")))
]
spreadsheet_id = call("create_spreadsheet", {"title": "nhl_b2b_analysis"})["spreadsheetId"]
sheet = call("list_sheets", {"spreadsheet_id": spreadsheet_id})
title = sheet["sheets"][0]["title"] if isinstance(sheet, dict) and "sheets" in sheet else "Sheet1"
call(
    "update_cells",
    {"spreadsheet_id": spreadsheet_id, "sheet": title, "range": f"A1:F{len(rows)}", "data": rows},
)
PY
