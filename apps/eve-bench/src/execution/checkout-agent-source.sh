#!/usr/bin/env bash
# Fetch exactly one immutable agent source revision into the Sandbox.
#
# Runs inside the Sandbox during provisioning, before any benchmark command.
# Inputs (environment):
#   EVE_BENCH_AGENT_URL       clone URL of the agent repository
#   EVE_BENCH_AGENT_REVISION  40-character commit SHA to check out
#   EVE_BENCH_AGENT_PATH      agent directory relative to the repository root
#   EVE_BENCH_AGENT_TOKEN     optional read token; used only for the fetch and
#                             unset before anything else runs
#
# Fails closed: a missing revision, a checkout that does not match the requested
# SHA, or a missing agent directory aborts provisioning. No fallback revision.
set -euo pipefail

rm -rf /tmp/eve-bench-agent-source
git init --quiet /tmp/eve-bench-agent-source
cd /tmp/eve-bench-agent-source
git remote add origin "$EVE_BENCH_AGENT_URL"

# Scope the credential to this fetch via an in-memory git config override rather
# than writing it to .git/config or the remote URL, so it never lands on disk.
if [ -n "${EVE_BENCH_AGENT_TOKEN:-}" ]; then
  export GIT_CONFIG_COUNT=1
  export GIT_CONFIG_KEY_0=http.https://github.com/.extraheader
  export GIT_CONFIG_VALUE_0="Authorization: Basic $(printf 'x-access-token:%s' "$EVE_BENCH_AGENT_TOKEN" | base64 | tr -d '\n')"
fi

git fetch --quiet --depth=1 origin "$EVE_BENCH_AGENT_REVISION"
unset EVE_BENCH_AGENT_TOKEN GIT_CONFIG_COUNT GIT_CONFIG_KEY_0 GIT_CONFIG_VALUE_0

git checkout --quiet --detach FETCH_HEAD
test "$(git rev-parse HEAD)" = "$EVE_BENCH_AGENT_REVISION"
test -d "$EVE_BENCH_AGENT_PATH"
