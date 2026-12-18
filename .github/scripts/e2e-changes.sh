#!/usr/bin/env bash
set -euo pipefail

if [[ "$GITHUB_EVENT_NAME" != pull_request && "$GITHUB_EVENT_NAME" != pull_request_review ]]; then
  echo "relevant=true" >> "$GITHUB_OUTPUT"
  exit 0
fi

paths='\.npmrc$|\.nvmrc$|package\.json$|tsconfig\.json$|turbo\.json$|pnpm-workspace\.yaml$|pnpm-lock\.yaml$'
paths+='|packages/(eve|eve-catalog|tracing)/|packages/(eve-code|eve-git|eve-computer-use|eve-custom-skills)/extension/|apps/fixtures/|e2e/'
paths+='|scripts/sandbox-image-tag\.mjs$|\.github/actions/(pnpm-install|sandbox-image)/|\.github/scripts/(discover-e2e-fixtures\.mjs|e2e-changes\.sh)$'
paths+="|\\.github/workflows/e2e-$1\\.yml$"
if [[ "$1" == local ]]; then
  paths+='|\.github/scripts/run-e2e-local-shard\.mjs$|packages/eve-self-improvement/|apps/docs/registry(\.json|/)'
elif [[ "$1" == vercel ]]; then
  paths+='|\.github/scripts/run-e2e-vercel-shard\.sh$|scripts/(build-profile-report\.mjs|workflow-stress-report\.(mjs|test\.mjs))$'
fi

# HEAD is the PR merge commit; its first parent is the base branch tip.
changed=$(git diff --name-only HEAD^1 HEAD)
if grep -qE "^($paths)" <<< "$changed"; then
  echo "relevant=true" >> "$GITHUB_OUTPUT"
else
  echo "relevant=false" >> "$GITHUB_OUTPUT"
fi
