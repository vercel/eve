#!/bin/sh
set -eu
cat > /app/answer.json <<'JSON'
{"tool": "symbols/get-sector-metrics", "arguments": {"symbol": "AAPL", "fields": "gross_margin,ebit_margin,ebitda_margin,net_margin,levered_fcf_margin,rtn_on_common_equity,return_on_total_capital,return_on_avg_tot_assets,capex_to_sales,assets_turnover,cash_from_operations_as_reported,net_inc_per_employee"}}
JSON
