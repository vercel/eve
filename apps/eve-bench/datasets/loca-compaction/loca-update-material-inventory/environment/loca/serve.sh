#!/bin/bash
# Runs the two LOCA MCP servers in this one container, because the evaluator reads the
# Google Sheets and WooCommerce databases together. The Google Sheets server also serves /evaluate.
set -u

serve() {
  port=$1
  shift
  python /opt/bridge.py --task-root /task --workspace /task/agent_workspace --port "$port" "$@" &
}

serve 8001 --server /opt/loca-bench/mcp_convert/mcps/woocommerce/server.py:WooCommerceMCPServer
serve 8002 --server /opt/loca-bench/mcp_convert/mcps/google_sheet/server.py:GoogleSheetMCPServer \
  --eval-cmd "python /opt/loca-bench/gem/envs/update_material_inventory_s2l/evaluation/main.py --agent_workspace /task/agent_workspace --groundtruth_workspace /task/groundtruth_workspace" \
  --eval-token loca-eval

# Exit as soon as any server dies so the container stops and the failure is visible.
wait -n
exit 1
