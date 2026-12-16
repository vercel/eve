#!/bin/bash
# Runs LOCA's Canvas MCP server, which also serves /evaluate.
set -u

python /opt/bridge.py --task-root /task --workspace /task/agent_workspace --port 8001 \
  --server /opt/loca-bench/mcp_convert/mcps/canvas/server.py:CanvasMCPServer \
  --server-kwargs '{"login_id": "ryan.brown93@mcp.com", "password": "BryapivvLK7C"}' \
  --eval-cmd "cd /task/agent_workspace && tar -xf agent_csvs.tar && rm agent_csvs.tar && cd /opt/loca-bench/gem/envs/canvas_list_test_s2l && python -c \"import sys; from check_local import check_local; ok, error = check_local('/task/agent_workspace', '/task/groundtruth_workspace'); print(error); sys.exit(0 if ok else 1)\"" \
  --eval-file agent_csvs.tar --eval-token loca-eval
