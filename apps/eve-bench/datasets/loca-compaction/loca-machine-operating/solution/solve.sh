#!/bin/sh
set -eu

# Read the 11:30 to 12:30 window from BigQuery, flag readings outside the ranges in the workbook,
# write anomaly_report.csv, then create the bucket and upload the file from the shared workspace.
here=$(dirname "$0")
python3 - "$here" <<'PY'
import csv
import json
import subprocess
import sys

import openpyxl

here = sys.argv[1]
url = "http://google-cloud:8000/mcp"


def call(tool, arguments):
    result = subprocess.run(
        ["python3", f"{here}/mcp_call.py", url, tool, json.dumps(arguments)],
        check=True,
        capture_output=True,
        text=True,
    )
    return result.stdout


query = (
    "SELECT timestamp, machine_id, sensor_type, reading FROM `local-project.machine_operating.live_sensor` "
    "WHERE timestamp >= '2025-08-19 11:30:00' AND timestamp <= '2025-08-19 12:30:00' "
    "ORDER BY timestamp, machine_id, sensor_type"
)
output = call("bigquery_run_query", {"query": query, "max_results": 10000})
readings = json.loads(output[output.index("[") :])

sheet = openpyxl.load_workbook("/workspace/machine_operating_parameters.xlsx")["Operating Parameters"]
ranges = {(row[0], row[2]): (row[4], row[5]) for row in sheet.iter_rows(min_row=2, values_only=True)}

with open("/workspace/anomaly_report.csv", "w", newline="") as handle:
    writer = csv.writer(handle)
    writer.writerow(["timestamp", "machine_id", "sensor_type", "reading", "normal_range"])
    for row in readings:
        low, high = ranges[(row["machine_id"], row["sensor_type"])]
        if row["reading"] < low or row["reading"] > high:
            writer.writerow([row["timestamp"], row["machine_id"], row["sensor_type"], row["reading"], f"{low} - {high}"])

call("storage_create_bucket", {"bucket_name": "iot_anomaly_reports"})
call(
    "storage_upload_file",
    {
        "bucket_name": "iot_anomaly_reports",
        "source_file_path": "/workspace/anomaly_report.csv",
        "destination_blob_name": "anomaly_report.csv",
    },
)
PY
