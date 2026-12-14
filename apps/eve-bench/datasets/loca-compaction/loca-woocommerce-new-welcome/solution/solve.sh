#!/bin/sh
set -eu

# Finds the customers with exactly one completed order in the past 7 days, adds each to the BigQuery
# customers table (or updates the existing row) with the welcome email marked as sent, and sends each of
# them the welcome email from welcome_email_template.md.
here=$(dirname "$0")
python3 - "$here" <<'PY'
import json
import re
import subprocess
import sys
from collections import defaultdict
from datetime import datetime, timedelta

here = sys.argv[1]
workspace = "/workspace"
store = "http://loca:8001/mcp"
bigquery = "http://loca:8002/mcp"
mail = "http://loca:8003/mcp"
table = "`local-project.woocommerce_crm.customers`"


def call(url, tool, arguments):
    result = subprocess.run(
        ["python3", f"{here}/mcp_call.py", url, tool, json.dumps(arguments)],
        check=True,
        capture_output=True,
        text=True,
    )
    return result.stdout


def paged(tool):
    items = []
    page = 1
    while True:
        batch = json.loads(call(store, tool, {"perPage": 100, "page": page}))
        items.extend(batch)
        if len(batch) < 100:
            return items
        page += 1


def query(sql):
    out = call(bigquery, "bigquery_run_query", {"query": sql})
    if "Error" in out.split("\n", 1)[0]:
        raise SystemExit(out)
    return out


def quote(value):
    return "'" + str(value).replace("'", "''") + "'"


now = datetime.now()
# Orders are stamped at the second the store was generated, so the oldest in-window ones are a little
# more than 7 days old by the time the agent runs: compare calendar days.
since = (now - timedelta(days=7)).date()
recent = defaultdict(list)
for order in paged("woo_orders_list"):
    if order["status"] == "completed" and datetime.fromisoformat(order["date_created"]).date() >= since:
        recent[order["customer_email"]].append(order)
first_time = {email: orders[0] for email, orders in recent.items() if len(orders) == 1}

customers = {c["email"]: c for c in paged("woo_customers_list")}
existing = json.loads(
    query(f"SELECT id, email FROM {table}").split("Results (showing", 1)[1].split("):\n", 1)[1]
)
rows = {row["email"]: row["id"] for row in existing}
next_id = max(rows.values(), default=0) + 1

stamp = now.strftime("%Y-%m-%dT%H:%M:%S")
for email, order in sorted(first_time.items()):
    customer = customers[email]
    if email in rows:
        query(
            f"UPDATE {table} SET welcome_email_sent = TRUE, welcome_email_date = {quote(stamp)}, "
            f"sync_date = {quote(stamp)}, first_order_date = {quote(order['date_created'])} "
            f"WHERE email = {quote(email)}"
        )
        continue
    phone = customer.get("billing", {}).get("phone") or ""
    query(
        f"INSERT INTO {table} (id, woocommerce_id, email, first_name, last_name, phone, date_created, "
        f"first_order_date, welcome_email_sent, welcome_email_date, sync_date, metadata) VALUES "
        f"({next_id}, {customer['id']}, {quote(email)}, {quote(customer['first_name'])}, "
        f"{quote(customer['last_name'])}, {quote(phone)}, {quote(customer['date_created'])}, "
        f"{quote(order['date_created'])}, TRUE, {quote(stamp)}, {quote(stamp)}, '{{}}')"
    )
    next_id += 1

template = open(f"{workspace}/welcome_email_template.md").read()
subject = re.search(r"## Email Subject\n(.+)", template).group(1).replace("[Store Name]", "Our Store")
body_template = template.split("## Email Body", 1)[1].split("\n---", 1)[0].strip()
products = sorted({o["product_name"] for orders in recent.values() for o in orders})
for email, order in sorted(first_time.items()):
    body = body_template.replace("{{customer_name}}", order["customer_name"])
    body = body.replace("{{order_id}}", str(order["order_number"]))
    body = body.replace("{{order_total}}", f"{order['product_price'] * order['quantity']:.2f}")
    body = body.replace("{{order_date}}", order["date_created"][:10])
    body = body.replace("[Store Name]", "Our Store")
    for index in range(3):
        body = body.replace(f"[Recommended Item {index + 1}]", products[index % len(products)])
    call(mail, "send_email", {"to": email, "subject": subject, "body": body})
PY
