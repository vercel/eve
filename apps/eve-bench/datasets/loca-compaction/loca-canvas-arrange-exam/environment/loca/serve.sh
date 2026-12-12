#!/bin/bash
# Runs the two LOCA MCP servers in this one container. The Canvas server also serves /evaluate.
set -u

serve() {
  port=$1
  shift
  python /opt/bridge.py --task-root /task --workspace /task/agent_workspace --port "$port" "$@" &
}

serve 8001 --server /opt/loca-bench/mcp_convert/mcps/canvas/server.py:CanvasMCPServer \
  --server-kwargs '{"login_id": "rkelly27@mcp.com", "password": "student_password_123"}' \
  --eval-cmd "cd /opt/loca-bench/gem/envs/canvas_arrange_exam_s2l && python -c \"import sys; from check_local import check_local; ok, error = check_local('/task/agent_workspace', '/task/groundtruth_workspace'); print(error); sys.exit(0 if ok else 1)\"" \
  --eval-file exam_schedule.xlsx --eval-token loca-eval
serve 8002 --server /opt/loca-bench/mcp_convert/mcps/email/server.py:EmailMCPServer \
  --server-kwargs '{"email": "rkelly27@mcp.com", "password": "ronald_81q2O"}'

# Exit as soon as any server dies so the container stops and the failure is visible.
wait -n
exit 1
