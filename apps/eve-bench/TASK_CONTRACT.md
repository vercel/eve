# Task and harness contract

`eve-bench` runs each task in an isolated Docker environment, invokes one harness, and then runs the task verifier. Dataset tasks use the Terminal-Bench-compatible directory structure described here; Harbor is not required to execute them.

## Task directory

A task directory must contain:

```text
task.toml
instruction.md
environment/Dockerfile       # required when task.toml has no docker_image
tests/test.sh
solution/solve.sh             # required by the oracle harness
```

`environment/docker-compose.yaml` is optional. When present, the runner starts the Compose project and treats the `main` service as the agent environment. Other services are task-owned sidecars.

Local dataset sources can put defaults under `_shared/task/` beside the task directories. `eve-bench tasks sync --dataset <name>` materializes those defaults at the usual task paths and overlays each task's own files. If there is a default `task.toml`, its tables are merged with the task's tables; task values (including arrays) replace defaults. Other `_shared/` files remain beside the resolved tasks for Compose build contexts and setup helpers. The sync directory's `resolved.json` lists the materialized paths to use with an external runner. eve-bench also materializes these tasks automatically when passed via `--task-dir`.

The supported `task.toml` fields are:

- `task.name` and top-level `schema_version`.
- `agent.timeout_sec` and `verifier.timeout_sec`. Both default to 15 minutes.
- `environment.docker_image`, `environment.build_timeout_sec`, `environment.cpus`, `environment.memory_mb`, `environment.memory`, `environment.allow_internet`, and `environment.network_mode`.
- `environment.mcp_servers`, where each entry has `name`, `transport`, `url`, and optional string `args`.
- `metadata.eve_bench.setup_args`, for tasks using shared defaults. These strings are written one per line to `environment/setup.args`, for the shared setup script to read without exposing additional variables to the harness.
- `verifier.env`, expanded from the runner host before the harness starts. Verifier-only values are not added to the harness environment.
- Top-level `artifacts`, where each entry has `source`, `destination`, and an optional Compose `service`.

See `src/core/task.ts` for the parser and `src/core/task.test.ts` for accepted examples.

## Trial lifecycle

For each task and attempt, the runner:

1. Resolves or builds the task image and starts its container or Compose project.
2. Uploads the prepared harness bundle to `/installed-agent`.
3. Uploads the task instruction to `/installed-agent/instruction.md` and invokes the harness in the task working directory.
4. Uploads the task's `tests/` to `/tests` (and the repository's shared `graders/` to `/graders` when `verifier.shared_graders = true`), runs `/tests/test.sh`, and reads `/logs/verifier/reward.txt`.
5. Copies declared artifacts and logs into the trial directory.
6. Removes the task environment and writes `trial.json`.

A harness implements `src/core/harness.ts`. It prepares a reusable bundle, optionally stages task-specific files, and returns the command and environment used for one trial. Harness credentials enter only the agent command; verifier environment values are applied later to the verifier command.

`solution/solve.sh` produces the reference answer. It does not invoke a grader. Each task's `tests/test.sh` selects its verifier; it can call a shared grader with task-specific expectations in `/tests`. Grader code, expectations, and verifier credentials are supplied after the agent finishes. Tasks that use `/graders` require this staging step when run outside eve-bench. The authoring grader copies `tests/support/`, when present, alongside the staged Vitest entrypoint so `EVAL.ts` can import shared helpers.

## Results

Each trial records the task, attempt, harness, model, reward, agent and verifier outcomes, timings, optional model usage, collected artifacts, and any error. The job writes all trial records plus a summary to `result.json` under `.generated/jobs/<job>/`.

Use `npm run bench -- jobs report <job>` to format a completed result and `npm run bench -- jobs diff <base> <candidate>` to compare task rewards.
