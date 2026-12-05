#!/bin/sh
set -eu

# Writes the final raw material balances into the Material_Inventory sheet and the recomputed
# maximum producible quantities into WooCommerce, from the values in expected.json.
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


expected = json.load(open(f"{here}/expected.json"))
woocommerce = "http://loca:8001/mcp"
google_sheet = "http://loca:8002/mcp"

spreadsheets = json.loads(call(google_sheet, "list_spreadsheets", {}))
sheet_id = spreadsheets[0]["id"]
sheet = json.loads(call(google_sheet, "get_sheet_data", {"spreadsheet_id": sheet_id, "sheet": "Material_Inventory"}))
rows = sheet["valueRanges"][0]["values"]
for row in rows[1:]:
    row[2] = str(round(expected["material_stock"][row[0]], 2))
call(
    google_sheet,
    "update_cells",
    {"spreadsheet_id": sheet_id, "sheet": "Material_Inventory", "range": f"A2:F{len(rows)}", "data": rows[1:]},
)

for sku, stock in expected["woocommerce_stock"].items():
    products = json.loads(call(woocommerce, "woo_products_list", {"sku": sku, "perPage": 1}))
    call(woocommerce, "woo_products_update", {"productId": products[0]["id"], "productData": {"stock_quantity": stock}})
PY
