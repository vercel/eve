---
title: "CLI"
description: "Complete reference for eve CLI commands to initialize, run, inspect, test, evaluate, and deploy durable AI agents."
related:
  - /docs/reference/agent-files
  - /docs/observability/instrumentation
  - /docs/guides/deployment
---

The `eve` CLI scaffolds, runs, inspects, and deploys agents. Run it from the application root or any directory beneath it. Running `eve` with no command runs `eve init` outside an eve project and `eve dev` inside one.

## Commands

| Command                                        | Description                                            |
| ---------------------------------------------- | ------------------------------------------------------ |
| `eve init [target]`                            | Create a new agent, or add one to an existing project  |
| `eve dev`                                      | Start the local development server and terminal UI     |
| `eve remote connect --url <url>`               | Open the terminal UI or print one remote response      |
| `eve remote info --url <url>`                  | Inspect an existing agent                              |
| `eve acp [url]`                                | Serve a local or existing agent through ACP over stdio |
| `eve info`                                     | Inspect the local application                          |
| `eve set model [model] [--reasoning <effort>]` | Change model and reasoning settings                    |
| `eve build` / `eve start`                      | Build or serve the application                         |
| `eve logs show [logid]` / `eve logs list`      | Inspect local diagnostic logs                          |
| `eve traces show [trace]` / `eve traces list`  | Inspect local traces                                   |
| `eve link` / `eve deploy`                      | Link or deploy a Vercel project                        |
| `eve eval`                                     | Run evals against a local or remote target             |
| `eve add [item]` / `eve registry <command>`    | Install and browse registry items                      |
| `eve extension <command>`                      | Create and build extension packages                    |
| `eve telemetry <command>`                      | Manage CLI telemetry collection                        |

## CLI telemetry

eve collects CLI telemetry by default. Run `eve telemetry disable` to turn it off for this machine, or set `EVE_TELEMETRY_DISABLED=1` for one command. See [CLI telemetry](/docs/reference/telemetry) for collected fields, exclusions, debug mode, and preference storage.

## `eve init`

```bash
eve init [target] [--template <template>] [--model <provider/model-id>] [--reasoning <effort>] [--non-interactive]
```

Creates a new agent app or adds an agent to an existing app. It always installs dependencies, and initializes Git in new directories.

| Target                                                                                                     | What happens                                                                                                                            |
| ---------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `eve init my-agent`                                                                                        | Creates an agent project in `my-agent/`                                                                                                 |
| `eve init my-agent --template <template>`                                                                  | Downloads a template (an official `apps/templates/<name>`, `owner/repo[/path][#ref]`, or `https://github.com/...` URL) into `my-agent/` |
| `eve init` or `eve init .` in an empty directory                                                           | Creates an agent project in the current directory                                                                                       |
| `eve init` or `eve init .` in a directory with files other than environment metadata and no `package.json` | Refuses to overwrite the directory. Pass a new or empty target, such as `eve init my-agent`                                             |
| `eve init` or `eve init .` in an existing project                                                          | Adds `agent/` plus missing `eve`, `ai`, and `zod` dependencies. Requires `package.json` and no existing `agent/` files                  |
| `eve init path/to/app`                                                                                     | Adds an agent to the existing package at `path/to/app`                                                                                  |

In non-interactive environments, an empty current directory (or one with only environment metadata) needs no target argument. A directory with other files and no `package.json` requires a new or empty target, such as `eve init my-agent`. A nested path such as `eve init apps/my-agent` creates missing parent directories.

In an interactive terminal, eve opens the TUI after scaffolding. Pass `-n` or `--non-interactive` to return instead; dependency installation and Git setup still run. Non-interactive and coding-agent invocations always return without starting a session.

New projects use the parent workspace's package manager, or the one that launched `eve init` when there is no workspace.

| Flag                        | Type   | Default                                              | Description                                                                                                                                                                                                     |
| --------------------------- | ------ | ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `-t, --template <template>` | string | unset                                                | Start from a template name under `vercel/eve/apps/templates`, `owner/repo[/path][#ref]`, or a `https://github.com/...` URL. Cannot be combined with `--agents`, `--model`, `--reasoning`, or existing projects. |
| `--model <model>`           | string | `openai/gpt-6-luna-fast`                             | Set the root agent's AI Gateway model ID.                                                                                                                                                                       |
| `--reasoning <effort>`      | enum   | `high` without `--model`; otherwise provider default | Set reasoning to `none`, `minimal`, `low`, `medium`, `high`, or `xhigh`. `provider-default` leaves the field unauthored.                                                                                        |
| `--agents <names>`          | string | unset                                                | Create a new workspace with comma-separated agent names, such as `support,research`, or add members to an existing workspace.                                                                                   |
| `-y, --yes`                 | flag   | off                                                  | Has no effect and prints a warning.                                                                                                                                                                             |
| `-n, --non-interactive`     | flag   | off                                                  | Scaffold and install dependencies without starting development.                                                                                                                                                 |

## `eve extension`

Commands for reusable [extension](/docs/extensions) packages. An extension declares distinct authoring and distribution roots in `package.json#eve.extension` (for example `"eve": { "extension": { "source": "./extension", "dist": "./dist/extension" } }`).

### `eve extension init`

```bash
eve extension init [target]
```

Creates a new extension package, installs dependencies, and initializes Git. Prints next steps instead of starting `eve dev`.

| Target                      | What happens                                                  |
| --------------------------- | ------------------------------------------------------------- |
| `eve extension init my-crm` | New extension package in `my-crm/`                            |
| `eve extension init .`      | Scaffold in the current empty directory                       |
| No target                   | Same as `.` for humans; coding agents get a short setup guide |

It cannot target a directory that already has a `package.json`. `-y` and `--yes` have no effect and print a warning.

See [Extensions](/docs/extensions) for authoring and mount details.

### `eve extension build`

```bash
eve extension build
```

Builds the extension's agent files into its configured `dist` root. It also writes type declarations and compatibility metadata, and fills the package `exports` map. The original TypeScript source is not required in the published package.

## Set model settings

`eve set model` changes the root agent's AI Gateway model, reasoning effort, or both, without opening the dev TUI:

```bash
eve set model openai/gpt-6-sol --reasoning high
eve set model --reasoning medium
```

Omit the model argument to keep the current model. eve writes both settings to `agent/agent.ts` in one source edit. `--reasoning` accepts `provider-default`, `none`, `minimal`, `low`, `medium`, `high`, or `xhigh`; `provider-default` removes the authored `reasoning` field.

The command validates and edits like `/model` in the dev TUI, and doesn't configure model credentials. It can't rewrite a model defined with `defineDynamic`, an environment expression, or a provider SDK model; change those in `agent.ts`. `--reasoning` still updates the root config when its model comes from an SDK call.

## Registry items

`eve add` and `eve registry` install and discover [shadcn registry](https://ui.shadcn.com/docs/registry) items. Official items use a kind and slug, such as `extension/agent-browser`; URLs and configured registry addresses also work.

```bash
eve add extension/agent-browser
eve add channel/linear
eve add channel/slack --skip-install
eve add https://example.com/r/my-extension.json --overwrite
eve registry add @acme=https://example.com/r/{name}.json
eve registry search browser
eve registry search browser --limit 5
eve registry search browser --registry @acme
eve registry view @acme/my-extension
eve add @acme/my-extension
```

`eve add` asks before running an official item's declared setup, and runs multiple flows in declaration order. Interactive Vercel-backed setup signs in and creates or links a project when needed. `--yes` accepts detected or recommended answers.

Coding agents should run `eve add <item> --non-interactive --yes`. This mode never prompts. When a setup decision is missing, the final NDJSON event includes a stable question key and a continuation command. Add the answer to that command as a repeatable `--answer 'key=<JSON value>'` option, which takes precedence over `--yes`. Follow a reported `eve link` prerequisite before retrying Vercel Connect setup. Don't put secrets in answers; use the integration's documented environment variable or secret store.

When setup is skipped, cancelled, or needs more input, eve prints or returns an `eve add <item> --skip-install` continuation. It reruns the item's setup flows without reinstalling registry files.

`eve registry add` records sources in `package.json#registries`. `eve registry list` shows the official catalog and all configured sources. `eve registry search` also searches [skills.sh](https://skills.sh) as `@skills`, and groups results by source with each source's result count. Search returns up to 10 matches per source; pass `--limit <count>` for 1 to 100. Pass `--registry` to list or search one URL or namespace. Official and other universal items with explicit file targets don't need shadcn project configuration.

[eve info, eve build, and eve start Commands](./_parts/cli/build-inspect-start.md "eve:include")

[eve dev, eve remote, eve logs, and eve traces Commands](./_parts/cli/dev-remote-logs-traces.md "eve:include")

## `eve link`

```bash
eve link
eve link --non-interactive --project <name-or-id> [--team <team-id-or-slug>]
```

Links the current directory to a Vercel project. After you select a team, create a project named for the agent or link an existing one. The picker shows recent projects; type a name and choose **Search for `'<name>'`** to search the rest of the team's projects. eve verifies the linked project ID, then pulls the project's environment so an AI Gateway credential (`VERCEL_OIDC_TOKEN` or `AI_GATEWAY_API_KEY`) lands in `.env.local`. Running it again re-links with fresh pickers. A pulled `VERCEL_OIDC_TOKEN` expires and refreshes only with a Vercel CLI login and this project link, so set `AI_GATEWAY_API_KEY` in CI or on a self-hosted server.

For CI or an agent, pass `--non-interactive` and `--project`. Like `vercel link`, `--project` accepts a Vercel project name or ID, and `--team` accepts a team ID or slug. This mode never opens a picker or browser. A running `eve dev` reloads env files automatically after the pull.

## `eve deploy`

```bash
eve deploy
eve deploy --non-interactive --yes [--project <name-or-id>] [--team <team-id-or-slug>]
```

Deploys the agent to Vercel production (`vercel deploy --prod`), installing dependencies first and pulling environment variables after. A linked project deploys with or without a TTY. In a terminal, an unlinked project signs in to Vercel if needed and runs the `eve link` pickers.

For CI or an agent, pass `--non-interactive --yes`; `--yes` confirms the production deployment. `--project` links that Vercel project and pulls its environment before deploying, and `--team` works as in `eve link`. Without `--project`, the directory must already be linked. This mode never opens a picker, browser, or login flow.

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

Without `--url`, `eve eval` starts its own local server on a free port with state under `.eve/eval-servers/<run id>/`, removed after the run unless you pass `--keep-state`. A kept directory stays until a later `eve eval` in the same app cleans it up. The server runs beside an `eve dev` session for the same agent without touching it.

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

## Recommended loop

1. Edit files under `agent/`.
2. `eve info` to confirm discovery or read diagnostics.
3. `eve dev` while iterating locally.
4. `eve build` before shipping.
5. `eve start` to smoke-test the built output locally.
