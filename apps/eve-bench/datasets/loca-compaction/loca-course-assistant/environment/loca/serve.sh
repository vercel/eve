#!/bin/bash
# Runs LOCA's email MCP server, logged in as the instructor, which also serves /evaluate.
set -u

python /opt/bridge.py --task-root /task --workspace /task/agent_workspace --port 8001 \
  --server /opt/loca-bench/mcp_convert/mcps/email/server.py:EmailMCPServer \
  --server-kwargs '{"email": "virginia_diaz@mcp.com", "password": "virginia_85W"}' \
  --eval-cmd "cd /opt/loca-bench/gem/envs/course_assistant_s2l && python -c \"import sys; from evaluation.check_local import main; sys.exit(0 if main() else 1)\"" \
  --eval-token loca-eval
