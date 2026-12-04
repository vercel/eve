#!/bin/sh
set -eu

here=$(dirname "$0")
cp "$here/record.csv" /workspace/record.csv

# Version B wins when its overall rate is higher: create the bucket. Otherwise write the log entry.
winner=$(awk -F, '/^overall/ { gsub("%", ""); print ($3 + 0 > $2 + 0) ? "B" : "A" }' "$here/record.csv")
if [ "$winner" = "B" ]; then
  python3 "$here/mcp_call.py" http://google-cloud:8000/mcp storage_create_bucket '{"bucket_name": "promo-assets-for-b"}'
else
  python3 "$here/mcp_call.py" http://google-cloud:8000/mcp logging_write_log \
    '{"log_name": "abtesting_logging", "message": "{'"'"'status'"'"': '"'"'AB_Test_Concluded'"'"', '"'"'winner'"'"': '"'"'A'"'"', '"'"'action'"'"': '"'"'No_Change'"'"'}"}'
fi
