#!/bin/bash
# Runs the three LOCA MCP servers in this one container, because the evaluator reads the
# email and Google Sheets databases together. The email server also serves /evaluate.
set -u

serve() {
  port=$1
  shift
  python /opt/bridge.py --task-root /task --workspace /task/agent_workspace --port "$port" "$@" &
}

serve 8001 --server /opt/loca-bench/mcp_convert/mcps/woocommerce/server.py:WooCommerceMCPServer
serve 8002 --server /opt/loca-bench/mcp_convert/mcps/google_sheet/server.py:GoogleSheetMCPServer
serve 8003 --server /opt/loca-bench/mcp_convert/mcps/email/server.py:EmailMCPServer \
  --server-kwargs '{"email": "admin@woocommerce.local", "password": "admin123"}' \
  --eval-cmd "python /opt/loca-bench/gem/envs/woocommerce_stock_alert_s2l/evaluation/main.py --agent_workspace /task/agent_workspace" \
  --eval-token loca-eval

# Exit as soon as any server dies so the container stops and the failure is visible.
wait -n
exit 1
