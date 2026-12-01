#!/bin/sh
set -u
dir=$(cd "$(dirname "$0")" && pwd)
: "${AI_GATEWAY_API_KEY:?AI_GATEWAY_API_KEY is required}"
: "${EVE_BENCH_FX_INSTRUCTION_PATH:?}"
: "${EVE_BENCH_FX_LOGS_DIR:?}"
: "${EVE_BENCH_FX_MODEL:?}"
: "${EVE_BENCH_FX_REASONING:?}"
: "${EVE_BENCH_FX_TASK_WORKDIR:?}"
# fx prefers VERCEL_OIDC_TOKEN to AI_GATEWAY_API_KEY and reads neither provider key.
unset VERCEL_OIDC_TOKEN OPENAI_API_KEY ANTHROPIC_API_KEY
export FX_PROVIDER=gateway
export FX_AUTO_UPGRADE=0
export FX_HOME="$EVE_BENCH_FX_LOGS_DIR/fx-home"
mkdir -p -m 700 "$FX_HOME"
# A task with MCP servers runs fx inside fx-mcp.mjs, which gives fx those servers for the run.
set --
if [ -n "${EVE_BENCH_FX_MCP_SERVERS:-}" ]; then
  set -- "$dir/arch/node" "$dir/fx-mcp.mjs" "$FX_HOME/mcp.json"
fi
report="$EVE_BENCH_FX_LOGS_DIR/fx.json"
diagnostics="$EVE_BENCH_FX_LOGS_DIR/fx.stderr.txt"
"$@" "$dir/arch/node" "$dir/supervise.mjs" "$EVE_BENCH_FX_LOGS_DIR/agent-timeout.json" \
  "$dir/arch/fx" ask --json --no-save --full-access \
  --model "$EVE_BENCH_FX_MODEL" --effort "$EVE_BENCH_FX_REASONING" \
  < "$EVE_BENCH_FX_INSTRUCTION_PATH" > "$report" 2> "$diagnostics"
exit_code=$?
cat "$report" "$diagnostics"
"$dir/arch/node" "$dir/write-result.mjs" "$report" "$diagnostics" "$EVE_BENCH_FX_LOGS_DIR/result.json" \
  "$EVE_BENCH_FX_TASK_WORKDIR/answer.json" "$exit_code" "$EVE_BENCH_FX_LOGS_DIR/agent-timeout.json"
exit "$exit_code"
