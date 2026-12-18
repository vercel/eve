#!/bin/bash
# Generates the task data, then runs the three LOCA MCP servers in this one container, because the
# evaluator reads the store, the BigQuery database and the mailbox together. The email server also
# serves /evaluate.
set -eu

# 64K setting of LOCA-bench's final_64k_set_config.json, seed 42. PYTHONHASHSEED pins set ordering.
mkdir -p /task/temp_preprocess
cd /task/temp_preprocess
PYTHONHASHSEED=0 python /opt/loca-bench/gem/envs/woocommerce_new_welcome_s2l/preprocess/main.py \
  --agent_workspace /task/agent_workspace --total-orders 180 --first-time-customers 40 \
  --noise-outside-window 6 --noise-incomplete 6 --seed 42 > /tmp/generate.log 2>&1 \
  || { cat /tmp/generate.log; exit 1; }
cd /

set +e

serve() {
  port=$1
  shift
  python /opt/bridge.py --task-root /task --workspace /task/agent_workspace --port "$port" "$@" &
}

serve 8001 --server /opt/loca-bench/mcp_convert/mcps/woocommerce/server.py:WooCommerceMCPServer
serve 8002 --server /opt/loca-bench/mcp_convert/mcps/google_cloud/server.py:GoogleCloudMCPServer
# The BigQuery server caches each query's result by its text and its SQL inserts and updates do not
# clear that cache, so the evaluator's own "SELECT * FROM customers" would return what the agent last
# saw if the agent ran the same text. The cache is cleared before evaluating.
serve 8003 --server /opt/loca-bench/mcp_convert/mcps/email/server.py:EmailMCPServer \
  --server-kwargs '{"email": "admin@woocommerce.local", "password": "admin123"}' \
  --eval-cmd "echo '{}' > /task/local_db/google_cloud/query_results.json && python /opt/loca-bench/gem/envs/woocommerce_new_welcome_s2l/evaluation/main.py --agent_workspace /task/agent_workspace" \
  --eval-token loca-eval

# Exit as soon as any server dies so the container stops and the failure is visible.
wait -n
exit 1
