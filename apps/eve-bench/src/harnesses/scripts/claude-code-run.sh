#!/bin/sh
set -u
dir=$(cd "$(dirname "$0")" && pwd)
: "${AI_GATEWAY_API_KEY:?AI_GATEWAY_API_KEY is required}"
export ANTHROPIC_BASE_URL="https://ai-gateway.vercel.sh/claude-code"
export ANTHROPIC_AUTH_TOKEN="$AI_GATEWAY_API_KEY"
export ANTHROPIC_API_KEY=""
export IS_SANDBOX=1
export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
export CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1
export CLAUDE_CONFIG_DIR="$CLAUDE_CODE_LOGS_DIR/config"
mkdir -p "$CLAUDE_CONFIG_DIR"
transcript="$CLAUDE_CODE_LOGS_DIR/transcript.ndjson"
# stream-json (which -p accepts only with --verbose) writes each message as it happens, so a run
# stopped at its deadline still shows whether the model answered.
"$dir/arch/node" "$dir/supervise.mjs" "$CLAUDE_CODE_LOGS_DIR/agent-timeout.json" "$dir/arch/claude" -p --dangerously-skip-permissions --output-format stream-json --verbose --model "$CLAUDE_CODE_MODEL" "$(cat "$CLAUDE_CODE_INSTRUCTION_PATH")" > "$transcript"
exit_code=$?
cat "$transcript"
"$dir/arch/node" "$dir/write-result.mjs" "$transcript" "$CLAUDE_CODE_LOGS_DIR/result.json" "$CLAUDE_CODE_TASK_WORKDIR/answer.json" "$exit_code" "$CLAUDE_CODE_LOGS_DIR/agent-timeout.json"
exit "$exit_code"
