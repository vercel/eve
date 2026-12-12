#!/bin/bash
# Runs the two LOCA MCP servers in this one container, because the evaluator reads the store and the
# mailbox together. The email server also serves /evaluate.
set -u

serve() {
  port=$1
  shift
  python /opt/bridge.py --task-root /task --workspace /task/agent_workspace --port "$port" "$@" &
}

serve 8001 --server /opt/loca-bench/mcp_convert/mcps/woocommerce/server.py:WooCommerceMCPServer
serve 8002 --server /opt/loca-bench/mcp_convert/mcps/email/server.py:EmailMCPServer \
  --server-kwargs '{"email": "admin@woocommerce.local", "password": "admin123"}' \
  --eval-cmd "python /opt/loca-bench/gem/envs/filter_low_selling_products_s2l/evaluation/main.py --agent_workspace /task/agent_workspace" \
  --eval-token loca-eval

# Exit as soon as any server dies so the container stops and the failure is visible.
wait -n
exit 1
