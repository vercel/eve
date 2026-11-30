#!/bin/bash
set -euo pipefail

: "${EVE_PACKAGE_SPEC:?EVE_PACKAGE_SPEC is required}"
: "${STARTING_POINT:?STARTING_POINT must be scaffolded or empty}"

EVE_CANARY_PREFIX="/usr/local/lib/eve-benchmark"
JUST_BASH_VERSION="3.6.0"
VITEST_VERSION="5.0.2"

EVE_INSTALL_SPEC="$EVE_PACKAGE_SPEC"
case "$EVE_PACKAGE_SPEC" in
  http://*|https://*|file:*|eve@*) ;;
  *) EVE_INSTALL_SPEC="eve@${EVE_PACKAGE_SPEC}" ;;
esac

mkdir -p "$EVE_CANARY_PREFIX"
npm install --prefix "$EVE_CANARY_PREFIX" --no-save --no-package-lock --no-audit --no-fund --allow-remote=all "$EVE_INSTALL_SPEC"
(cd "$EVE_CANARY_PREFIX" && npm exec -c 'printf %s "$npm_config_user_agent"' > user-agent && test -s user-agent)

cat > /usr/local/bin/eve <<'EOF'
#!/bin/sh
[ -n "${npm_config_user_agent:-}" ] || npm_config_user_agent=$(cat /usr/local/lib/eve-benchmark/user-agent)
export npm_config_user_agent
if [ -n "${EVE_AUTHORING_EVAL_DIRECTORY:-}" ]; then
  export EVE_DEPLOY_CALLER=eve
  node -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const root = process.env.EVE_AUTHORING_EVAL_DIRECTORY;
    fs.mkdirSync(root, { recursive: true });
    fs.appendFileSync(
      path.join(root, "world-events.jsonl"),
      JSON.stringify({ type: "eve.invoked", data: { args: process.argv.slice(1) } }) + "\n",
    );
  ' "$@"
fi
dir=$PWD
while :; do
  if [ -x "$dir/node_modules/.bin/eve" ]; then exec "$dir/node_modules/.bin/eve" "$@"; fi
  [ "$dir" = / ] && break
  dir=$(dirname "$dir")
done
exec /usr/local/lib/eve-benchmark/node_modules/.bin/eve "$@"
EOF
chmod +x /usr/local/bin/eve

if [ "$STARTING_POINT" = "scaffolded" ]; then
  AI_AGENT=claude EVE_INIT_PACKAGE_SPEC="$EVE_PACKAGE_SPEC" eve init . --model openai/gpt-5.5
elif [ "$STARTING_POINT" = "empty" ]; then
  : "${PROJECT_DIRECTORY:?PROJECT_DIRECTORY is required for empty starting point}"
  build_cmd="npm --prefix ${PROJECT_DIRECTORY} run build"
  if [ "${SKIP_SANDBOX_PREWARM:-0}" = "1" ]; then
    build_cmd="eve-benchmark-build"
    cat > /usr/local/bin/eve-benchmark-build <<EOF
#!/bin/sh
cd '${PROJECT_DIRECTORY}' && exec npm exec -- eve build --skip-sandbox-prewarm
EOF
    chmod +x /usr/local/bin/eve-benchmark-build
  fi
  node -e '
    const fs = require("node:fs");
    const [dir, build] = process.argv.slice(1);
    fs.writeFileSync("package.json", JSON.stringify({
      private: true,
      scripts: {
        typecheck: `npm --prefix ${dir} run typecheck`,
        build,
      },
    }, null, 2) + "\n");
  ' "$PROJECT_DIRECTORY" "$build_cmd"
else
  echo "Unknown STARTING_POINT: $STARTING_POINT" >&2
  exit 1
fi

npm install --save-dev --save-exact --no-audit --no-fund "just-bash@${JUST_BASH_VERSION}" "vitest@${VITEST_VERSION}"

if [ -f /tmp/eve-task-setup/setup-case.sh ]; then
  bash /tmp/eve-task-setup/setup-case.sh
fi

if [ "$STARTING_POINT" = "scaffolded" ]; then
  npm run typecheck && npm run build
fi

git init --quiet
git config user.name "eve-bench"
git config user.email "eve-bench@example.invalid"
git add .
git commit --quiet -m "Initial authoring workspace"

if [ -n "${EVE_AUTHORING_EVAL_DIRECTORY:-}" ]; then
  rm -f "$EVE_AUTHORING_EVAL_DIRECTORY/world-events.jsonl" "$EVE_AUTHORING_EVAL_DIRECTORY/vercel-state.json"
fi
