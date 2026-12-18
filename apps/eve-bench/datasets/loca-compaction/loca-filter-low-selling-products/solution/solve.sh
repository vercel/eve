#!/bin/sh
set -eu

# Moves every product in stock for more than 90 days with fewer than 10 sales in the last 30 days into
# "Outlet/Clearance", writes discount_products.csv sorted by days in stock then discount ratio, and
# mails it to each subscriber using the email template.
here=$(dirname "$0")
python3 - "$here" <<'PY'
import csv
import json
import subprocess
import sys
from datetime import datetime

here = sys.argv[1]
workspace = "/task/agent_workspace"
store = "http://loca:8001/mcp"
mail = "http://loca:8002/mcp"


def call(url, tool, arguments):
    result = subprocess.run(
        ["python3", f"{here}/mcp_call.py", url, tool, json.dumps(arguments)],
        check=True,
        capture_output=True,
        text=True,
    )
    return json.loads(result.stdout)


products = []
page = 1
while True:
    batch = call(store, "woo_products_list", {"perPage": 100, "page": page})
    products.extend(batch)
    if len(batch) < 100:
        break
    page += 1

now = datetime.now()
low = []
for p in products:
    days = (now - datetime.fromisoformat(p["date_created"])).days
    sales = int(next(m["value"] for m in p["meta_data"] if m["key"] == "sales_last_30_days"))
    if days > 90 and sales < 10:
        regular = float(p["regular_price"])
        sale = float(p["sale_price"]) if p.get("sale_price") else regular
        low.append((days, (regular - sale) / regular, p, regular, sale))
low.sort(key=lambda item: (-item[0], item[1]))

categories = call(store, "woo_products_categories_list", {"perPage": 100})
outlet = next((c for c in categories if c["name"] == "Outlet/Clearance"), None)
if outlet is None:
    outlet = call(store, "woo_products_categories_create", {"categoryData": {"name": "Outlet/Clearance"}})
call(
    store,
    "woo_products_batch_update",
    {"update": [{"id": item[2]["id"], "categories": [{"id": outlet["id"]}]} for item in low]},
)

with open(f"{workspace}/discount_products.csv", "w", newline="") as handle:
    writer = csv.writer(handle)
    writer.writerow(["Product Name", "Original Price", "Promotional Price", "Discount Ratio"])
    for _, ratio, p, regular, sale in low:
        writer.writerow([p["name"], f"{regular:.2f}", f"{sale:.2f}", f"{ratio * 100:.3f}"])

template = open(f"{workspace}/email_template.txt").read()
subscribers = json.load(open(f"{workspace}/subscriber.json"))["subscriber_list"]
for subscriber in subscribers:
    call(
        mail,
        "send_email",
        {
            "to": subscriber["email"],
            "subject": "Clearance Promotion: Outlet/Clearance Deals",
            "body": template.replace("{customer_fullname}", subscriber["name"]),
            "attachments": [f"{workspace}/discount_products.csv"],
        },
    )
PY
