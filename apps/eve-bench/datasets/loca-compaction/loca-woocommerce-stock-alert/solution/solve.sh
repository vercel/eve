#!/bin/sh
set -eu

# One Stock Alert sheet row and one alert email per low-stock product (stock_quantity < stock_threshold),
# filled in from the store's data in low_stock.json, as the email template describes.
here=$(dirname "$0")
python3 - "$here" <<'PY'
import json
import subprocess
import sys

here = sys.argv[1]


def call(url, tool, arguments):
    result = subprocess.run(
        ["python3", f"{here}/mcp_call.py", url, tool, json.dumps(arguments)],
        check=True,
        capture_output=True,
        text=True,
    )
    return result.stdout


products = json.load(open(f"{here}/low_stock.json"))
manager = open("/workspace/purchasing_manager_email.txt").read().strip()

spreadsheets = json.loads(call("http://loca:8002/mcp", "list_spreadsheets", {}))
sheet_id = next(s["id"] for s in spreadsheets if s["title"] == "WooCommerce Stock Alert")
sheet_url = f"https://docs.google.com/spreadsheets/d/{sheet_id}"

rows = [
    [
        str(p["id"]),
        p["name"],
        p["sku"],
        str(p["stock_quantity"]),
        str(p["stock_threshold"]),
        p["supplier"]["name"],
        p["supplier"]["supplier_id"],
        p["supplier"]["contact"],
    ]
    for p in products
]
call(
    "http://loca:8002/mcp",
    "update_cells",
    {"spreadsheet_id": sheet_id, "sheet": "Stock Alert", "range": f"A2:H{len(rows) + 1}", "data": rows},
)

for p in products:
    body = f"""Dear Purchasing Manager,

The system has detected that the following product's stock level is below the safety threshold. Please take immediate action:

## Product Information
- **Product Name**: {p['name']}
- **SKU**: {p['sku']}
- **Current Stock**: {p['stock_quantity']}
- **Safety Threshold**: {p['stock_threshold']}
- **Supplier**: {p['supplier']['name']}
- **Supplier Contact**: {p['supplier']['contact']}

## Action Required
Please review the stock levels and consider placing a purchase order to replenish inventory.

For detailed information and to update the purchase requisition list, please visit the Google Sheets link: {sheet_url}

Best regards,
Stock Alert System
"""
    call(
        "http://loca:8003/mcp",
        "send_email",
        {"to": manager, "subject": f"[Stock Alert] {p['name']} Stock Below Safety Threshold", "body": body},
    )
PY
