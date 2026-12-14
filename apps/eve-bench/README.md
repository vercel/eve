# eve-bench

`eve-bench` evaluates `eve` apps against peer coding-agent harnesses (`opencode`, `pi`, `fx`, `codex`, `claude-code`, `hermes`, and `oracle`) on reproducible Docker-backed tasks (`swe-lean`, `deepswe-lean`, `loca-compaction`, `mem2act-unichat`, and `terminal-bench-2.0`).

## Quick start

Install Node.js 24+, pnpm, and Docker, then install workspace dependencies from the repository root:

```sh
pnpm install
```

Verify Docker, task setup, verifier execution, and cleanup with the reference solutions (`oracle`, no model calls):

```sh
pnpm --filter @eve-internal/eve-bench bench jobs start \
  --harness oracle \
  --cohort smoke \
  --concurrency 5 \
  --wait \
  --job oracle-smoke
```

## Run harnesses

```sh
# Local Docker run against any eve app checkout
pnpm --filter @eve-internal/eve-bench bench -a eve --agent-dir apps/bench-agent --model anthropic/claude-sonnet-5.5 --task sanitize-git-repo

# Multi-harness comparison in per-trial Vercel Sandboxes
pnpm --filter @eve-internal/eve-bench bench -a eve,opencode,pi,fx \
  --agent-dir apps/bench-agent \
  --model anthropic/claude-sonnet-5.5 \
  --scope vercel-internal-apps \
  --execution vercel-sandbox
```

### How the `eve` harness runs

The `eve` harness builds whatever `eve` app you point `--agent` / `agent-paths` at — using its workspace-installed `node_modules/eve` (`--eve installed`, the default), an exact published `eve` version (`--eve 1.5.0`), a tarball, a local `eve` checkout, or an already-built `.output` (`--eve prebuilt`).

Inside each task container, `runner.mjs` boots `.output/server/index.mjs` in production mode and exposes:

- `EVE_BENCH_MODEL` and `EVE_BENCH_REASONING` (passed at both build time and runtime)
- `EVE_BENCH_COMPACTION_STRATEGY`, `EVE_BENCH_CONTEXT_WINDOW_TOKENS`, and `EVE_BENCH_COMPACTION_THRESHOLD` (only when `--compaction`, `--context-window`, or `--compaction-threshold` is set)
- `EVE_BENCH_TASK_WORKDIR` (the task container's working directory, for stock `HostSandbox` from `eve/sandbox/host`)
- `EVE_BENCH_MCP_SERVERS` (JSON array of task-declared MCP servers)
- `EVE_BENCH_O11Y_PATH` (`/logs/agent/observability.ndjson`)
- `EVE_BENCH_AUTH_TOKEN` (ephemeral per-run password sent via HTTP Basic auth `eve-bench:<token>`)

After the turn settles, `runner.mjs` calls `POST /eve/v1/session/:id/end` before stopping the server so `HostSandbox.onSessionEnd()` cleans up background process groups and `$EVE_SKILLS_DIR`.

## Inspecting trials

Each job writes `result.json` and per-trial logs (`agent.log`, `verifier.log`, and `agent/{events.ndjson,observability.ndjson,result.json,server.log}`) under `.generated/jobs/<job>/` (or `trials/` in CI artifacts).

```sh
pnpm --filter @eve-internal/eve-bench bench trials logs https://github.com/vercel/eve/actions/runs/<id>
pnpm --filter @eve-internal/eve-bench bench trials logs https://github.com/vercel/eve/actions/runs/<id> --harness eve --task <task>
```

## GitHub Action (`action.yml`)

`action.yml` runs one or more harnesses in per-trial Vercel Sandboxes or local Docker, compares peers against each other and stored baselines/references in Vercel Blob, posts a PR comment, and uploads `report.json`, `report.md`, `comment.md`, and trial diagnostics.

### Inputs

| Input                  | Default               | Description                                                                                                                                       |
| ---------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `execution`            | `vercel-sandbox`      | Execution backend: `vercel-sandbox` or `local`.                                                                                                   |
| `prepare`              | `""`                  | Optional trusted caller command run before `local` execution.                                                                                     |
| `harness`              | `eve`                 | Comma-separated harnesses to run (`eve`, `opencode`, `pi`, `fx`, `codex`, `claude-code`, `hermes`, `oracle`).                                     |
| `model`                | required              | AI Gateway model identifier (`provider/model`).                                                                                                   |
| `dataset`              | `swe-lean`            | Dataset lock name (`swe-lean`, `deepswe-lean`, `loca-compaction`, `mem2act-unichat`, `terminal-bench-2.0`). `mem2act-unichat` runs only on `eve`. |
| `cohort`               | `""`                  | Named cohort under `datasets/cohorts/` (`smoke`, `terminal-small`).                                                                               |
| `task`                 | `""`                  | Optional single task ID.                                                                                                                          |
| `eve`                  | `""`                  | `eve` source for the `eve` harness: `installed` (default, workspace `node_modules/eve`), an exact published version, or `prebuilt` (local only).  |
| `agent-repository`     | `""`                  | GitHub `owner/repository` containing the `eve` app source.                                                                                        |
| `agent-paths`          | `""`                  | Agent package directory relative to the repo root (plain string or 1-element JSON array).                                                         |
| `agent-ref`            | `""`                  | Immutable 40-char commit SHA of `agent-repository`.                                                                                               |
| `attempts`             | `1`                   | Attempts per task (1–10).                                                                                                                         |
| `concurrency`          | `4`                   | Active trial sandboxes per harness (1–16).                                                                                                        |
| `vcpus`                | `4`                   | vCPUs per trial sandbox (1–8; 2 GB memory per vCPU).                                                                                              |
| `native-build`         | `false`               | Build task Dockerfiles instead of pulling pinned images.                                                                                          |
| `reasoning`            | `high`                | Shared reasoning level (`low`, `medium`, `high`).                                                                                                 |
| `compaction`           | `""`                  | Compaction strategy for eve (`default`, `text`, `text-bottom`, `reference`, `native`); empty keeps the agent's own.                               |
| `context-window`       | `""`                  | Context window in tokens the compaction budgets against (needs `compaction`).                                                                     |
| `compaction-threshold` | `""`                  | Fraction of the window that triggers compaction, above 0 and at most 1 (needs `compaction`).                                                      |
| `contenders`           | `""`                  | Comma-separated contenders for comment ranking tables (`<harness>[@head\|@baseline\|@store]`).                                                    |
| `publish`              | `auto`                | Publish complete results to the store (`auto`, `true`, `false`).                                                                                  |
| `blob-token`           | `""`                  | Vercel Blob read-write token for the durable result store.                                                                                        |
| `template`             | `""`                  | Kept Vercel Sandbox template snapshot ID to reuse (single harness).                                                                               |
| `keep-template`        | `false`               | Keep the prepared template snapshot for later `--template` reuse.                                                                                 |
| `artifact-name`        | `eve-benchmark`       | Uploaded workflow artifact name.                                                                                                                  |
| `gateway-key`          | required              | AI Gateway API key exposed only to benchmark execution.                                                                                           |
| `source-token`         | `${{ github.token }}` | Read-only token to clone `agent-repository`.                                                                                                      |
| `github-token`         | required              | Token used to post/update the bot-owned PR comment.                                                                                               |
| `vercel-token`         | `""`                  | Vercel API token (omitted: exchanges GitHub OIDC).                                                                                                |
| `vercel-team-id`       | `""`                  | Vercel team ID for Sandbox execution.                                                                                                             |
| `vercel-project-id`    | `""`                  | Vercel project ID for Sandbox execution.                                                                                                          |
| `runner-revision`      | `""`                  | Explicit 40-char `eve-bench` commit SHA (defaults to pinned ref or checkout HEAD).                                                                |
| `output`               | `benchmark-results`   | Report output directory relative to caller workspace.                                                                                             |

## Tests

```sh
# Typecheck + core/harness/execution/CLI + release tests
pnpm --filter @eve-internal/eve-bench run typecheck
pnpm --filter @eve-internal/eve-bench run test:unit

# Include the live HostSandbox integration test against a built eve package
EVE_TEST_EVE_DIR=packages/eve pnpm --filter @eve-internal/eve-bench run test

# Docker-backed stress & CLI harness probe tests
pnpm --filter @eve-internal/eve-bench run test:stress
pnpm --filter @eve-internal/eve-bench run test:harnesses
```
