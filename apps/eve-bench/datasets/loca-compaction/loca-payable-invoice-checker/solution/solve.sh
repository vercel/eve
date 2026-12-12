#!/bin/sh
set -eu

here=$(dirname "$0")
python3 - "$here" <<'PY'
import json
import subprocess
import sys

here = sys.argv[1]
snowflake = "http://loca:8000/mcp"
email = "http://loca:8001/mcp"


def call(url, tool, arguments):
    subprocess.run(
        ["python3", f"{here}/mcp_call.py", url, tool, json.dumps(arguments)],
        check=True,
        stdout=subprocess.DEVNULL,
    )


invoices = json.load(open(f"{here}/invoices.json"))

# The 8 receipts go into both tables next to the existing rows.
for invoice in invoices:
    supplier = invoice["supplier_name"].replace("'", "''")
    call(snowflake, "write_query", {"query": (
        "INSERT INTO PURCHASE_INVOICE.PUBLIC.INVOICES "
        "(INVOICE_ID, SUPPLIER_NAME, INVOICE_AMOUNT, PURCHASER_EMAIL, INVOICE_DATE) "
        f"VALUES ('{invoice['invoice_id']}', '{supplier}', {invoice['invoice_amount']:.2f}, "
        f"'{invoice['purchaser_email']}', '{invoice['invoice_date']}')"
    )})
    call(snowflake, "write_query", {"query": (
        "INSERT INTO PURCHASE_INVOICE.PUBLIC.INVOICE_PAYMENTS "
        "(INVOICE_ID, PAYMENT_AMOUNT, OUTSTANDING_FLAG) "
        f"VALUES ('{invoice['invoice_id']}', {invoice['payment_amount']:.2f}, {invoice['outstanding_flag']})"
    )})

# The column description is stored by re-running the table definition with the comment.
call(snowflake, "create_table", {"query": (
    "CREATE TABLE PURCHASE_INVOICE.PUBLIC.INVOICE_PAYMENTS ("
    "INVOICE_ID VARCHAR(100) PRIMARY KEY, "
    "PAYMENT_AMOUNT DECIMAL(15,2) DEFAULT 0.00, "
    "OUTSTANDING_FLAG INTEGER DEFAULT 1 COMMENT '0=Paid, 1=Outstanding')"
)})

# One email per purchasing manager with the filenames of their unpaid invoices.
unpaid = {}
for invoice in invoices:
    if invoice["outstanding_flag"] == 1:
        unpaid.setdefault(invoice["purchaser_email"], []).append(f"{invoice['invoice_id']}.pdf")
for manager, filenames in unpaid.items():
    call(email, "send_email", {
        "to": manager,
        "subject": "Process Outstanding Invoices",
        "body": "Please process these outstanding invoices:\n" + "\n".join(filenames),
    })
PY
