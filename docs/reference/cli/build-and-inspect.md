---
title: "Build, Inspect, Start, and Eval Commands"
description: "Reference for eve info, eve build, eve start, and eve eval."
---

Build, inspection, production server, and eval commands from the [CLI reference](/docs/reference/cli).

## `eve info`

```bash
eve info [--json]
```

| Flag     | Type | Default | Description  |
| -------- | ---- | ------- | ------------ |
| `--json` | flag | off     | Emit as JSON |

Run `eve info` first when something behaves unexpectedly. It shows which files eve found and what the agent includes, and reports discovery diagnostics without starting the dev server. Static instructions appear in source order with their `system` or `user` role; dynamic instructions are runtime-only and don't appear.

### JSON output

`eve info --json` prints one JSON object, so scripts and CI checks don't need to read files under `.eve/`:

| Field              | Type             | Description                                                                               |
| ------------------ | ---------------- | ----------------------------------------------------------------------------------------- |
| `appRoot`          | string           | Application root                                                                          |
| `agentRoot`        | string or `null` | Agent directory, or `null` when the project could not be compiled                         |
| `layout`           | string or `null` | Project layout                                                                            |
| `status`           | string           | Compile status, such as `ready` or `failed`; `unavailable` when nothing compiled          |
| `diagnostics`      | object or `null` | Discovery diagnostic counts: `{ errors, warnings }`                                       |
| `model`            | string or `null` | Root agent model id                                                                       |
| `instructions`     | string or `null` | Static instruction files with their roles                                                 |
| `skills`           | string[]         | Static skill names                                                                        |
| `tools`            | string[]         | Root agent tool names                                                                     |
| `toolInputSchemas` | object           | Each tool's input schema as eve sends it to the model (see below)                         |
| `subagents`        | string[]         | Declared subagent names                                                                   |
| `schedules`        | string[]         | Schedule names                                                                            |
| `channels`         | object[]         | Effective channel routes: `{ name, kind, method, urlPath }`                               |
| `messaging`        | object           | Session route patterns: `{ create, messages, stream }`                                    |
| `artifacts`        | object or `null` | Paths to the compiled manifest, discovery manifest, diagnostics, module map, and metadata |

`toolInputSchemas.root` maps each root agent tool name, including namespaced extension tools, to its JSON Schema. `toolInputSchemas.subagents` holds the same map for each declared subagent, keyed by its path from the root. For example, a `reviewer` that `forecaster` declares is `forecaster/reviewer`.

Each schema is the form eve sends to the model:

- Validation-library schemas such as Zod set `additionalProperties: false` on closed objects.
- Plain JSON Schema stays as written.
- Tools that run as `serve` tasks, including agent tools, include the optional `taskId` input.

```json
{
  "tools": ["get_weather"],
  "toolInputSchemas": {
    "root": {
      "get_weather": {
        "type": "object",
        "properties": { "city": { "type": "string" } },
        "required": ["city"],
        "additionalProperties": false
      }
    },
    "subagents": {
      "forecaster": {},
      "forecaster/reviewer": {
        "check_source": {
          "type": "object",
          "properties": { "url": { "type": "string" } },
          "required": ["url"],
          "additionalProperties": false
        }
      }
    }
  }
}
```

`toolInputSchemas` covers only tools compiled from tool files. It omits provider-managed tools such as `web_search`, dynamic tools, connection tools, the runtime-generated subagent and remote agent tools, and `eve__task_wait` and `eve__task_cancel`. It also doesn't reflect transformations a model provider applies before the model reads a schema.

## `eve build`

```bash
eve build [--profile <path>] [--skip-sandbox-prewarm]
```

Compiles and bundles the agent, prepares sandbox artifacts, writes the host output, and prints its path. When discovery fails, it prints the full diagnostics report (severity, message, source path) and the diagnostics artifact path.

`eve build` doesn't type-check TypeScript, so code with a type error can build and then fail at run time. Run `tsc` before you deploy. Projects created with `eve init` include it as the `typecheck` script:

```bash
npm run typecheck && eve build
```

Pass `--skip-sandbox-prewarm` when you only need compiled output, such as before a separate typecheck. Don't deploy that output, because it might not start its configured sandbox.

Bundles preserve custom Node.js resolution conditions from `--conditions`, `-C`, or `NODE_OPTIONS`, so compilation and the bundle resolve each package to the same export. For example, `NODE_OPTIONS="--conditions=react-server" eve build` selects the `react-server` export of packages that publish one.

eve loads `server-only` and `client-only` imports as empty modules. Code shared with a Next.js app can keep them without a resolution condition or a dependency on either package.

| Flag                     | Type   | Default | Description                                                                                   |
| ------------------------ | ------ | ------- | --------------------------------------------------------------------------------------------- |
| `--profile <path>`       | string | off     | Best-effort versioned JSON report with build-phase timings and final output-size measurements |
| `--skip-sandbox-prewarm` | flag   | off     | Skip sandbox preparation; the output might not be deployable                                  |

Use a profile to establish a baseline before changing the build pipeline:

```bash
eve build --profile .eve/build-profiles/baseline.json
```

eve writes the profile only after a successful build. It records total time, phase timings, and the output's file count, raw bytes, and per-file gzip bytes. Vercel output adds a subtotal for each `.func` directory, so app and flow bundles compare separately. Self-hosted output adds `deploymentId`, the content-derived build identity. eve passes it to the Workflow World as `WORKFLOW_DEPLOYMENT_ID` when that variable isn't set. The profile path resolves from the app root; keep it outside the published output directory. A collection or write failure emits a warning without failing the build.

Builds can run while a dev server is active and alongside other builds. A failed build leaves the last successful `.output/` and agent summary untouched.

Inspection and development flows write these stable artifacts under `.eve/`:

| Artifact                                       | Description                                        |
| ---------------------------------------------- | -------------------------------------------------- |
| `.eve/discovery/agent-discovery-manifest.json` | What eve found on disk                             |
| `.eve/discovery/diagnostics.json`              | Authored-shape errors and warnings                 |
| `.eve/compile/compiled-agent-manifest.json`    | The compiled agent definition eve loads at runtime |
| `.eve/compile/compile-metadata.json`           | Build-time metadata and paths                      |
| `.eve/compile/module-map.mjs`                  | Compiled module entrypoints eve imports at runtime |

## `eve start`

```bash
eve start [--host <host>] [--port <port>] [--no-schedules]
```

| Flag             | Type   | Default            | Description                                   |
| ---------------- | ------ | ------------------ | --------------------------------------------- |
| `--host <host>`  | string | all interfaces     | Host interface to bind                        |
| `--port <port>`  | number | `$PORT`, then 3000 | Port to listen on                             |
| `--no-schedules` | flag   | schedules on       | Start without running authored cron schedules |

Serves the built output and prints the listening URL.

Set `EVE_SCHEDULES_DISABLED=1` or `true` (case-insensitive) to disable authored cron schedules at runtime. This also applies when you run `node .output/server/index.mjs` directly. Other values leave schedules on. HTTP requests and workflow jobs still run, and eve prints a `schedules disabled` line. `--no-schedules` sets the variable to `1` for the spawned server only; omit it to keep any value you set.

Use this setting when [scaling self-hosted replicas](/docs/guides/deployment/self-hosted-operations#run-schedules). It also disables authored cron dispatch on Vercel if set there, but not explicit schedule dispatch in `eve dev`.

For self-hosted deployments, copy the app source, `.output/`, and installed dependencies together. Preserve the relative layout of workspace packages, because startup loads sandbox modules from the deployed source. The deployment directory can differ from the build directory.

## `eve eval`

```bash
eve eval [evalId...] [--url <url>] [options]
```

Runs the given evals, or all discovered evals when you omit ids. Ids match exactly or by directory prefix, so `eve eval weather` runs everything under `evals/weather/`.

| Exit code | Meaning                                                                  |
| --------- | ------------------------------------------------------------------------ |
| `0`       | Every eval passed                                                        |
| `1`       | An eval failed: a failed check, an execution error, or a `--strict` miss |
| `2`       | Configuration error                                                      |

Without `--url`, `eve eval` starts its own local server on a free port with state under `.eve/eval-servers/<run id>/`, removed after the run unless you pass `--keep-state`. A kept directory, including Workflow data in `.workflow-data/`, stays until a later `eve eval` in the same app cleans it up. The server runs beside an `eve dev` session for the same agent without touching it.

| Flag                     | Type   | Default | Description                                                    |
| ------------------------ | ------ | ------- | -------------------------------------------------------------- |
| `--url <url>`            | string | none    | Remote agent URL (skip local host startup)                     |
| `--tag <tag...>`         | string | none    | Run only evals carrying a tag                                  |
| `--exclude-tag <tag...>` | string | none    | Skip evals carrying a tag                                      |
| `--strict`               | flag   | off     | Below-threshold scores also fail the exit code                 |
| `--list`                 | flag   | off     | Print evals selected by the tag filters, without running them  |
| `--timeout <ms>`         | number | none    | Per-eval timeout in milliseconds                               |
| `--max-concurrency <n>`  | number | 8       | Max concurrent eval executions                                 |
| `--repeat <n>`           | number | 1       | Run every eval n times to measure repeatability                |
| `--json`                 | flag   | off     | Output results as JSON                                         |
| `--junit <path>`         | string | none    | Write JUnit XML results to a file                              |
| `--skip-report`          | flag   | off     | Skip eval-defined reporters (e.g. Braintrust)                  |
| `--keep-state`           | flag   | off     | Keep the local eval server's state after the run (not `--url`) |
| `--verbose`              | flag   | off     | Stream per-eval logs and workflow run IDs to stdout            |

See [Evals](/docs/evals) for authoring evals.
