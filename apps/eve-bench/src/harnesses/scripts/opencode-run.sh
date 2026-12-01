#!/bin/sh
set -eu
dir=$(cd "$(dirname "$0")" && pwd)
: "${OPENCODE_INSTRUCTION_PATH:?}"
: "${OPENCODE_LOGS_DIR:?}"
: "${OPENCODE_MODEL:?}"
: "${OPENCODE_TASK_WORKDIR:?}"
: "${AI_GATEWAY_API_KEY:?}"
# The anthropic provider reaches AI Gateway too, so it authenticates with the same key.
export ANTHROPIC_API_KEY="$AI_GATEWAY_API_KEY"
# The catalog compiled into the pinned binary replaces the models.dev fetch.
export OPENCODE_DISABLE_MODELS_FETCH=1
export OPENCODE_DISABLE_AUTOUPDATE=1
export XDG_CONFIG_HOME="$OPENCODE_LOGS_DIR/xdg-config"
export XDG_DATA_HOME="$OPENCODE_LOGS_DIR/xdg-data"
export XDG_STATE_HOME="$OPENCODE_LOGS_DIR/xdg-state"
export XDG_CACHE_HOME="$OPENCODE_LOGS_DIR/xdg-cache"
mkdir -p "$XDG_CONFIG_HOME/opencode" "$XDG_DATA_HOME" "$XDG_STATE_HOME" "$XDG_CACHE_HOME"
"$dir/arch/node" "$dir/config-writer.mjs" "$XDG_CONFIG_HOME/opencode/opencode.json"
cp "$XDG_CONFIG_HOME/opencode/opencode.json" "$OPENCODE_LOGS_DIR/opencode.json"
model="$OPENCODE_MODEL"
if [ -n "${OPENCODE_REASONING:-}" ]; then model="$model#$OPENCODE_REASONING"; fi
# The instruction goes on stdin, the only verbatim path: run joins its message arguments with
# each one containing a space wrapped in quotes (inner quotes escaped), and also re-appends
# everything after --, so an argument message reached the model quoted and twice.
set +e
"$dir/arch/node" "$dir/supervise.mjs" "$OPENCODE_LOGS_DIR/agent-timeout.json" "$dir/arch/opencode" run --standalone --format json --auto --thinking -m "$model" <"$OPENCODE_INSTRUCTION_PATH" >"$OPENCODE_LOGS_DIR/events.ndjson" 2>&1
code=$?
set -e
cat "$OPENCODE_LOGS_DIR/events.ndjson"
"$dir/arch/node" "$dir/result.mjs" "$dir/arch/opencode" "$OPENCODE_LOGS_DIR" "$OPENCODE_TASK_WORKDIR/answer.json" "$code"
exit "$code"
