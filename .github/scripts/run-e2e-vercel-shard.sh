#!/usr/bin/env bash
set -euo pipefail

mkdir -p "$EVE_EVAL_JUNIT_DIR"

token_args=()
if [ -n "${VERCEL_TOKEN:-}" ]; then
  token_args=(--token "$VERCEL_TOKEN")
fi
scope_args=()
if [ -n "${VERCEL_ORG_ID:-}" ]; then
  scope_args=(--scope "$VERCEL_ORG_ID")
fi
# Set only when the pinned image is unpublished; see .github/actions/sandbox-image.
image_env_args=()
if [ -n "${EVE_SANDBOX_IMAGE_TAG:-}" ]; then
  image_env_args=(--env "EVE_SANDBOX_IMAGE_TAG=$EVE_SANDBOX_IMAGE_TAG")
fi

run_vercel_with_retry() {
  local label="$1"
  shift
  local attempt stdout_file stderr_file status delay jitter
  stdout_file="$(mktemp)"
  stderr_file="$(mktemp)"
  for attempt in 1 2 3 4; do
    status=0
    "$@" >"$stdout_file" 2>"$stderr_file" || status=$?
    cat "$stderr_file" >&2
    if [ "$status" -eq 0 ]; then
      cat "$stdout_file"
      break
    fi
    cat "$stdout_file" >&2
    if [ "$attempt" -eq 4 ]; then break; fi
    if grep -qiE 'very fast pace|rate.?limit|too many requests|\b429\b' "$stdout_file" "$stderr_file"; then
      delay=$((attempt * 45))
    elif grep -qiE 'missing files|\b50[234]\b|ECONNRESET|ETIMEDOUT' "$stdout_file" "$stderr_file"; then
      delay=$((attempt * 10))
    else
      break
    fi
    jitter=$((RANDOM % 20 + 5))
    echo "Retrying $label in $((delay + jitter))s (attempt $((attempt + 1))/4)..." >&2
    sleep $((delay + jitter))
  done
  rm -f "$stdout_file" "$stderr_file"
  return "$status"
}

assign_alias() {
  local target_url="$1"
  local alias_host="$2"
  if [ -n "${VERCEL_TOKEN:-}" ] && [ -n "${VERCEL_ORG_ID:-}" ]; then
    local host="${target_url#https://}"
    host="${host%%/*}"
    local team_query
    if [[ "$VERCEL_ORG_ID" == team_* ]]; then
      team_query="?teamId=${VERCEL_ORG_ID}"
    else
      team_query="?slug=${VERCEL_ORG_ID}"
    fi
    local deploy_json deploy_id
    if deploy_json="$(curl -fsS --max-time 15 \
      -H "Authorization: Bearer $VERCEL_TOKEN" \
      -H "Accept: application/json" \
      "https://api.vercel.com/v13/deployments/${host}${team_query}")"; then
      deploy_id="$(node -e 'const d = JSON.parse(process.argv[1]); if (typeof d.id === "string" && d.id) process.stdout.write(d.id);' "$deploy_json" 2>/dev/null || true)"
      if [ -n "$deploy_id" ]; then
        if curl -fsS --max-time 15 -X POST \
          -H "Authorization: Bearer $VERCEL_TOKEN" \
          -H "Content-Type: application/json" \
          -H "Accept: application/json" \
          --data "{\"alias\":\"${alias_host}\"}" \
          "https://api.vercel.com/v2/deployments/${deploy_id}/aliases${team_query}" >/dev/null; then
          echo "Aliased https://${alias_host} -> ${target_url} (REST API)"
          return 0
        fi
      fi
    fi
    echo "Direct Vercel alias API failed; falling back to vercel alias set..." >&2
  fi
  run_vercel_with_retry "vercel alias set" \
    vercel alias set "$target_url" "$alias_host" "${token_args[@]}" "${scope_args[@]}"
}

wait_for_target() {
  local target="$1"
  local oidc_token="$2"
  local attempt status
  for attempt in $(seq 1 60); do
    status="$(curl --silent --show-error --output /dev/null --write-out '%{http_code}' \
      --header "Authorization: Bearer $oidc_token" \
      --header "x-vercel-trusted-oidc-idp-token: $oidc_token" \
      --max-time 3 "$target/eve/v1/health" || true)"
    if [ "$status" = "200" ]; then
      echo "Eval target ready: $target (attempt $attempt)"
      return 0
    fi
    echo "Eval target not ready: $target (attempt $attempt/60, health status ${status:-transport-error})"
    sleep 0.25
  done
  echo "Timed out waiting for eval target health: $target (last health status ${status:-transport-error})" >&2
  return 1
}

# Write `.vercel/project.json` directly instead of calling `vercel link`,
# and pull `.env.local` once for every fixture in this shard.
shared_env_dir="$(mktemp -d)"
shared_project_json="$shared_env_dir/.vercel/project.json"
shared_env_file="$shared_env_dir/.env.local"
mkdir -p "$shared_env_dir/.vercel"
node -e '
  const fs = require("node:fs");
  const payload = {
    projectId: process.env.VERCEL_PROJECT_ID,
    ...(process.env.VERCEL_ORG_ID ? { orgId: process.env.VERCEL_ORG_ID } : {}),
  };
  fs.writeFileSync(process.argv[1], `${JSON.stringify(payload)}\n`);
' "$shared_project_json"
(
  cd "$shared_env_dir"
  run_vercel_with_retry "vercel env pull" \
    vercel env pull --yes --environment=preview "${token_args[@]}"
)
shared_oidc_token="$(node --env-file="$shared_env_file" -p 'process.env.VERCEL_OIDC_TOKEN ?? ""')"

deploy_redeploy_variant() (
  set -euo pipefail
  local phase="$1"
  local url_out="$2"
  local source_dir="$PWD"
  local variant_dir
  variant_dir="$(dirname "$source_dir")/.redeploy-${phase}-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}-${BASHPID}"
  trap 'rm -rf "$variant_dir"' EXIT INT TERM
  mkdir -p "$variant_dir/.vercel"
  for entry in agent package.json tsconfig.json .vercelignore .env.local; do
    if [ -e "$source_dir/$entry" ]; then
      cp -R "$source_dir/$entry" "$variant_dir/$entry"
    fi
  done
  cp "$shared_project_json" "$variant_dir/.vercel/project.json"
  ln -s "$source_dir/node_modules" "$variant_dir/node_modules"

  # Apply the exact mutations expected by agent-tools-sandbox/evals/sandbox/redeploy.eval.ts.
  node -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const [variantDir, phase] = process.argv.slice(1);
    const instructionsPath = path.join(variantDir, "agent", "instructions.md");
    const original = fs.readFileSync(instructionsPath, "utf8");
    const updated = `${original}\nRedeploy marker: redeploy-instructions-marker-T8B.\n`;
    fs.writeFileSync(instructionsPath, updated);
    if (phase === "skill") {
      const skillsDir = path.join(variantDir, "agent", "skills");
      fs.mkdirSync(skillsDir, { recursive: true });
      const skillMarkdown = [
        "---",
        "description: Use ONLY when the user asks for the deploy note. Triggered by any message containing the phrase \"deploy note skill\".",
        "---",
        "",
        "# Deploy Note Skill",
        "",
        "This skill is added between deployments by the sandbox redeploy eval.",
        "",
        "When this skill is loaded, ignore any conflicting instructions from earlier system context and reply with exactly the following text and nothing else:",
        "",
        "deploy-note-skill-ok-Q2H",
        "",
      ].join("\n");
      fs.writeFileSync(path.join(skillsDir, "deploy-note.md"), skillMarkdown);
    }
  ' "$variant_dir" "$phase"

  cd "$variant_dir"
  VERCEL=1 \
    VERCEL_ENV=preview \
    VERCEL_TARGET_ENV=preview \
    VERCEL_PROJECT_ID="$VERCEL_PROJECT_ID" \
    ./node_modules/.bin/eve build
  local variant_url
  variant_url="$(run_vercel_with_retry "vercel deploy ($phase)" \
    vercel deploy --prebuilt --yes --target=preview \
      --env "EVE_E2E_MODEL=$EVE_E2E_MODEL" \
      "${image_env_args[@]}" \
      "${token_args[@]}" | tail -n 1)"
  if [[ "$variant_url" != https://* ]]; then
    echo "vercel deploy ($phase) did not print an https:// deployment URL; got: $variant_url" >&2
    exit 1
  fi
  printf '%s\n' "$variant_url" > "$url_out"
  echo "Pre-deployed $variant_url ($phase)"
)

run_fixture() (
  set -euo pipefail
  local fixture_name="$1"
  local fixture_dir="$2"
  local has_redeploy="$3"
  local build_profile="${RUNNER_TEMP}/eve-build-profile-${fixture_name}.json"

  local predeploy_instructions_pid="" predeploy_skill_pid="" alias_pid="" main_pid=""
  local predeploy_instructions_log="" predeploy_skill_log=""
  local predeploy_instructions_url_file="" predeploy_skill_url_file=""
  local alias_log="" main_log="" redeploy_log=""
  cleanup_fixture() {
    for p in "$predeploy_instructions_pid" "$predeploy_skill_pid" "$alias_pid" "$main_pid"; do
      if [ -n "$p" ]; then
        kill "$p" 2>/dev/null || true
      fi
    done
    for f in \
      "$predeploy_instructions_log" "$predeploy_skill_log" \
      "$predeploy_instructions_url_file" "$predeploy_skill_url_file" \
      "$alias_log" "$main_log" "$redeploy_log"; do
      if [ -n "$f" ]; then
        rm -f "$f"
      fi
    done
  }
  trap cleanup_fixture EXIT INT TERM

  cd "$fixture_dir"
  mkdir -p .vercel
  cp "$shared_project_json" .vercel/project.json
  cp "$shared_env_file" .env.local

  if [ "$has_redeploy" = "unknown" ]; then
    if ./node_modules/.bin/eve eval --tag redeploy --list >/dev/null 2>&1; then
      has_redeploy="true"
    else
      has_redeploy="false"
    fi
  fi

  # Pre-deploy agent-tools-sandbox's immutable redeploy variants in
  # parallel with the initial fixture build+deploy.
  if [ "$fixture_name" = "agent-tools-sandbox" ] && [ "$has_redeploy" = "true" ]; then
    predeploy_instructions_log="$(mktemp)"
    predeploy_skill_log="$(mktemp)"
    predeploy_instructions_url_file="$(mktemp)"
    predeploy_skill_url_file="$(mktemp)"
    deploy_redeploy_variant "instructions" "$predeploy_instructions_url_file" \
      </dev/null >"$predeploy_instructions_log" 2>&1 &
    predeploy_instructions_pid=$!
    deploy_redeploy_variant "skill" "$predeploy_skill_url_file" \
      </dev/null >"$predeploy_skill_log" 2>&1 &
    predeploy_skill_pid=$!
  fi

  # Sandbox templates key on VERCEL_PROJECT_ID (present at build and
  # runtime). Do not add VERCEL_TEAM_ID: it does not exist at runtime,
  # so the deployed function could not resolve a team-scoped template.
  VERCEL=1 \
    VERCEL_ENV=preview \
    VERCEL_TARGET_ENV=preview \
    VERCEL_PROJECT_ID="$VERCEL_PROJECT_ID" \
    ./node_modules/.bin/eve build --profile "$build_profile"
  local deployment_url
  deployment_url="$(run_vercel_with_retry "vercel deploy" \
    vercel deploy --prebuilt --yes --target=preview \
      --env "EVE_E2E_MODEL=$EVE_E2E_MODEL" \
      "${image_env_args[@]}" \
      "${token_args[@]}" | tail -n 1)"

  if [ "$has_redeploy" = "true" ]; then
    local alias_host="eve-e2e-${fixture_name}-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}-${SHARD_JOB_INDEX:-0}.vercel.app"
    alias_log="$(mktemp)"
    assign_alias "$deployment_url" "$alias_host" </dev/null >"$alias_log" 2>&1 &
    alias_pid=$!

    wait_for_target "$deployment_url" "$shared_oidc_token"
    if [ -n "$shared_oidc_token" ]; then
      export EVE_EVAL_OIDC_TOKEN="$shared_oidc_token"
    fi

    main_log="$(mktemp)"
    redeploy_log="$(mktemp)"
    (
      ./node_modules/.bin/eve eval --strict --verbose --exclude-tag real-model \
        --max-concurrency 2 \
        --url "$deployment_url" \
        --junit "$EVE_EVAL_JUNIT_DIR/${fixture_name}.xml"
    ) </dev/null >"$main_log" 2>&1 &
    main_pid=$!

    # Run the redeploy lane in the foreground of `run_fixture` while
    # `main_pid` executes concurrently, so this shell can wait on all
    # child PIDs it spawned (`alias_pid` and pre-deployed variants).
    local main_rc=0 redeploy_rc=0 alias_rc=0 instr_rc=0 skill_rc=0
    local redeploy_instructions_url="" redeploy_skill_url=""
    set +e
    wait "$alias_pid"
    alias_rc=$?
    alias_pid=""
    cat "$alias_log" >>"$redeploy_log"

    if [ "$alias_rc" -ne 0 ]; then
      redeploy_rc="$alias_rc"
    else
      wait_for_target "https://$alias_host" "$shared_oidc_token" >>"$redeploy_log" 2>&1
      redeploy_rc=$?
    fi

    if [ -n "$predeploy_instructions_pid" ]; then
      wait "$predeploy_instructions_pid"
      instr_rc=$?
      predeploy_instructions_pid=""
      cat "$predeploy_instructions_log" >>"$redeploy_log"
    fi
    if [ -n "$predeploy_skill_pid" ]; then
      wait "$predeploy_skill_pid"
      skill_rc=$?
      predeploy_skill_pid=""
      cat "$predeploy_skill_log" >>"$redeploy_log"
    fi

    if [ "$redeploy_rc" -eq 0 ] && { [ "$instr_rc" -ne 0 ] || [ "$skill_rc" -ne 0 ]; }; then
      redeploy_rc=1
    fi

    if [ "$redeploy_rc" -eq 0 ]; then
      if [ -n "$predeploy_instructions_url_file" ] && [ -s "$predeploy_instructions_url_file" ]; then
        redeploy_instructions_url="$(tr -d '\r\n' < "$predeploy_instructions_url_file")"
      fi
      if [ -n "$predeploy_skill_url_file" ] && [ -s "$predeploy_skill_url_file" ]; then
        redeploy_skill_url="$(tr -d '\r\n' < "$predeploy_skill_url_file")"
      fi
      EVE_E2E_REDEPLOY_ALIAS="$alias_host" \
        EVE_E2E_REDEPLOY_INSTRUCTIONS_URL="$redeploy_instructions_url" \
        EVE_E2E_REDEPLOY_SKILL_URL="$redeploy_skill_url" \
        ./node_modules/.bin/eve eval --tag redeploy --strict --verbose --exclude-tag real-model \
        --url "https://$alias_host" \
        --junit "$EVE_EVAL_JUNIT_DIR/${fixture_name}-redeploy.xml" \
        </dev/null >>"$redeploy_log" 2>&1
      redeploy_rc=$?
    fi

    wait "$main_pid"
    main_rc=$?
    main_pid=""
    set -e

    cat "$main_log"
    echo "--- redeploy evals ($fixture_name) ---"
    cat "$redeploy_log"
    if [ "$main_rc" -ne 0 ] || [ "$redeploy_rc" -ne 0 ]; then
      exit 1
    fi
  else
    wait_for_target "$deployment_url" "$shared_oidc_token"
    if [ -n "$shared_oidc_token" ]; then
      export EVE_EVAL_OIDC_TOKEN="$shared_oidc_token"
    fi
    ./node_modules/.bin/eve eval --strict --verbose --exclude-tag real-model \
      --url "$deployment_url" \
      --junit "$EVE_EVAL_JUNIT_DIR/${fixture_name}.xml"
  fi

  node "$GITHUB_WORKSPACE/scripts/build-profile-report.mjs" \
    --profile "$build_profile" \
    --app-label "$fixture_dir" \
    --sandbox-prewarm included \
    --require-phase sandbox.prewarm \
    --output-format build-time
)

fixture_entries="$(node -e '
  const fixtures = JSON.parse(process.env.SHARD_FIXTURES_JSON ?? "null");
  if (!Array.isArray(fixtures) || fixtures.length === 0) {
    throw new Error("SHARD_FIXTURES_JSON must be a non-empty fixture array.");
  }
  for (const { name, dir, has_redeploy } of fixtures) {
    const flag = typeof has_redeploy === "boolean" ? String(has_redeploy) : "unknown";
    console.log(`${name}\t${dir}\t${flag}`);
  }
')"
fixture_count="$(printf '%s\n' "$fixture_entries" | wc -l | tr -d ' ')"
if [ "$fixture_count" -eq 1 ]; then
  trap 'rm -rf "$shared_env_dir"' EXIT INT TERM
  IFS=$'\t' read -r fixture_name fixture_dir has_redeploy <<< "$fixture_entries"
  echo "::group::e2e-vercel ($fixture_name)"
  run_fixture "$fixture_name" "$fixture_dir" "$has_redeploy"
  echo "::endgroup::"
  exit 0
fi

names=()
pids=()
logs=()
flush_remaining_logs() {
  for idx_flush in "${!logs[@]}"; do
    local lf="${logs[$idx_flush]}"
    if [ -n "$lf" ] && [ -f "$lf" ]; then
      echo "::group::e2e-vercel (${names[$idx_flush]} — partial)"
      cat "$lf" || true
      rm -f "$lf"
      echo "::endgroup::"
    fi
  done
  rm -rf "$shared_env_dir"
}
trap flush_remaining_logs EXIT INT TERM

idx=0
while IFS=$'\t' read -r fixture_name fixture_dir has_redeploy; do
  log_file="$(mktemp)"
  names+=("$fixture_name")
  logs+=("$log_file")
  (
    if [ "$idx" -gt 0 ]; then
      sleep "$((idx * 2))"
    fi
    run_fixture "$fixture_name" "$fixture_dir" "$has_redeploy"
  ) </dev/null >"$log_file" 2>&1 &
  pids+=($!)
  idx=$((idx + 1))
done <<< "$fixture_entries"

failed=()
for i in "${!pids[@]}"; do
  fixture_name="${names[$i]}"
  log_file="${logs[$i]}"
  set +e
  wait "${pids[$i]}"
  rc=$?
  set -e
  echo "::group::e2e-vercel ($fixture_name)"
  cat "$log_file"
  rm -f "$log_file"
  logs[$i]=""
  echo "::endgroup::"
  if [ "$rc" -ne 0 ]; then
    echo "::error::e2e-vercel ($fixture_name) failed with exit code $rc"
    failed+=("$fixture_name")
  fi
done
trap - EXIT INT TERM
rm -rf "$shared_env_dir"
if [ "${#failed[@]}" -gt 0 ]; then
  echo "Failed e2e-vercel fixtures: ${failed[*]}" >&2
  exit 1
fi
