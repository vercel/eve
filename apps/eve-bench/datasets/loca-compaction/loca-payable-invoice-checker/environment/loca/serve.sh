#!/bin/bash
# Runs both LOCA MCP servers in this container, each as its own bridge process, and exits when one dies.
set -u

python /opt/bridge.py --port 8000 \
  --server /opt/loca-bench/mcp_convert/mcps/snowflake/server.py:SnowflakeMCPServer \
  --task-root /task --workspace /task/agent_workspace \
  --eval-cmd "python -m gem.envs.payable_invoice_checker_s2l.evaluation.main --agent_workspace /task/agent_workspace --groundtruth_workspace /task/groundtruth_workspace" \
  --eval-token loca-eval &

python /opt/bridge.py --port 8001 \
  --server /opt/loca-bench/mcp_convert/mcps/email/server.py:EmailMCPServer \
  --server-kwargs '{"email": "walkera@mcp.com", "password": "AW0808!6v5nP"}' \
  --task-root /task --workspace /task/agent_workspace &

wait -n
exit 1
