## `eve dev`

```bash
eve dev [options]
```

Starts a local development server and terminal UI. To connect the UI to an existing agent, use `eve remote connect --url <url>`.

| Flag                                | Type   | Default            | Description                                                               |
| ----------------------------------- | ------ | ------------------ | ------------------------------------------------------------------------- |
| `--host <host>`                     | string | `127.0.0.1`        | Host interface to bind                                                    |
| `--port <port>`                     | number | `$PORT`, then 2000 | Port to listen on                                                         |
| `--no-ui`                           | flag   | UI on              | Start the server without an interactive UI                                |
| `--no-default-extensions`           | flag   | extensions on      | Do not mount bundled development extensions                               |
| `--name <name>`                     | string | app folder name    | Title shown in the terminal UI                                            |
| `--input <text>`                    | string | none               | Pre-fill the prompt input                                                 |
| `--show-tools <mode>`               | enum   | `auto-collapsed`   | Tool-call rendering                                                       |
| `--show-reasoning <mode>`           | enum   | `auto-collapsed`   | Reasoning rendering; only `full` displays reasoning (other modes hide it) |
| `--show-subagents <mode>`           | enum   | `collapsed`        | Subagent task rendering: `full`, `collapsed`, or `hidden`                 |
| `--show-connection-auth <mode>`     | enum   | `full`             | Connection-authorization rendering                                        |
| `--assistant-response-stats <mode>` | enum   | `tokensPerSecond`  | Assistant header statistic                                                |
| `--context-size <tokens>`           | number | none               | Model context window size                                                 |
| `--logs <mode>`                     | enum   | `error`            | Display `none`, `error`, `warn`, `debug`, or `all` logs                   |

`localDev()` refuses callers connecting from another machine, including through the dev proxy of an eve framework integration. When `--host` binds another interface, such as `0.0.0.0`, those callers need another authenticator in the channel's `auth` list. A same-machine tunnel or reverse proxy, such as ngrok, cloudflared, or a local nginx, connects locally. eve authenticates every caller it forwards as `local-dev`, so put an authenticator in front of any dev server you expose that way.

Bundled development extensions mount without adding files to your project; pass `--no-default-extensions` to disable them. See [Self-Modification](/docs/guides/self-modification).

A fresh `eve init` opens the TUI and reuses an available model connection or opens `/login`; chat needs no Vercel project, channels, or integrations. Use `/model` to change models and settings, and `/add` to install an addition. `--input` text stays editable in the prompt. See [Terminal UI](/docs/guides/dev-tui) for credential precedence and login options.

### Run without the UI

With `--no-ui`, or when the terminal isn't a TTY, `eve dev` prints one line after it loads the agent and starts accepting requests:

```text
[DEV] ready at http://127.0.0.1:2000
```

It is the last startup line. Wait for it instead of sleeping for a fixed time. If startup fails, `eve dev` exits with a non-zero code without printing it. Stop the server by sending `SIGINT` or `SIGTERM` to its process ID:

```bash
eve dev --no-ui > eve-dev.log 2>&1 &
pid=$!
until grep -q '^\[DEV\] ready at ' eve-dev.log; do
  kill -0 "$pid" 2>/dev/null || { cat eve-dev.log; exit 1; }
  sleep 0.5
done
# send requests to the URL on the ready line
kill "$pid"
```

### Local development lifecycle

A second interactive `eve dev` for the same app root reconnects to the running server when it is on loopback and healthy. Each terminal UI gets a fresh client session on the shared server. Passing `--host`, `--port`, or a `PORT` value skips reconnection and reports the running server instead.

`eve dev` runs the agent in-process and reloads changed files under `agent/` and local `.env` files on edit. In-flight steps finish on the version they started with, and the next step or turn uses the latest reload. The terminal UI keeps its session across reloads, so the next turn continues the conversation. `/new` ends that session and clears the transcript; the next prompt starts a fresh session with a new sandbox.

Sessions live in memory for the lifetime of the `eve dev` process and end when the server stops. To clear cached local sandbox templates manually, stop `eve dev` before deleting `.eve/sandbox-cache/`.

Local dev records traces under `.eve/traces/`, bounded by age, size, and a keep-newest floor. Configure the store with `EVE_TRACES*` in `.env.local`, or disable it with `agent/instrumentation/local.ts`; see [`eve traces`](#retention).

## `eve acp`

```bash
eve acp [--url <url>] [--scope <team>] [-H "Name: value"]
```

`eve acp` reserves stdin and stdout for newline-delimited JSON-RPC and sends diagnostics to stderr. Without a URL, it runs an isolated local development server. With `-u, --url <url>`, it bridges ACP to that server's existing eve HTTP API. Pass `--scope <team>` (or set `EVE_VERCEL_SCOPE`) to specify the Vercel team that owns the URL target, and repeat `-H, --header <header>` for custom request headers. See [Agent Client Protocol (ACP)](/docs/protocols/acp) for client configuration and supported features.

## `eve remote`

Use `eve remote` only with an explicit existing agent URL:

```bash
eve remote connect --url https://agent.example.com
eve remote connect "Summarize station telemetry" --url https://agent.example.com --print
eve remote info --url https://agent.example.com
```

Remote commands never start a local application.

### `eve remote connect`

```bash
eve remote connect --url <url> [--session <id>] [--name <name>] [--input <text>] [-H "Name: value"]
eve remote connect <prompt> --url <url> --print [-H "Name: value"]
```

`-u` is a shorthand for `--url`. Without `--print`, `connect` opens the interactive UI and requires a terminal. Pass `--session <id>` to replay and continue an existing durable session instead of starting a new one (`--session` can't be combined with `--print`), and `--name <name>` to set the title shown in the terminal UI. With `--print` and a required positional `<prompt>` argument, it sends one message, writes only the final assistant text to stdout, and exits. It exits nonzero with an error on stderr if the turn fails, is cancelled, or needs input or authorization. It also fails if the stream ends before the turn finishes. The error includes the session ID once the server accepted the message. Each `--print` starts a new conversation and can't answer pending requests; use the `eve/client` API for that or for multi-turn scripts. `--input` pre-fills the interactive UI and can't be combined with `--print`.

Interactive `connect` accepts the same display flags as [`eve dev`](#eve-dev): `--show-tools`, `--show-reasoning`, `--show-subagents`, `--show-connection-auth`, `--assistant-response-stats`, `--context-size`, and `--logs`. The `--show-*` flags control rendering, not model reasoning effort. Set effort with `eve set model --reasoning <effort>` or `eve init --reasoning <effort>`.

Use `-H, --header <header>` for a bearer token or another request header; repeat it for multiple headers. For HTTP Basic authentication, put credentials in the URL; eve sends them as a Basic `Authorization` header and removes them from the target URL.

### `eve remote info`

```bash
eve remote info --url <url> [-H "Name: value"] [--json]
```

Verifies the existing agent and prints its inspection response. Use `-H, --header <header>` for protected targets; repeat it for multiple headers.

## `eve logs`

```bash
eve logs            # print the most recent diagnostic log
eve logs list          # list logs, most recent first
eve logs show <logid>  # print a specific log
eve logs --dump     # prepend the log's environment dump
eve logs --events   # interleave session events from the local workflow store
```

Each interactive `eve dev` process writes a private JSON Lines diagnostic log under `.eve/logs/`, whatever the transcript shows. It captures stderr, stdout (including sandbox and reload lines), tool failures, workflow errors, and eve framework log records. Each line is one JSON record with `at` and `source` fields.

A log id is the file name without `.log`, such as `dev-2026-07-15T12-00-00.000Z-123`. `eve logs show <logid>` also accepts the file name or the `.eve/logs/...` path printed in the dev transcript. It also accepts an unambiguous id prefix with or without `dev-`, so `eve logs 2026-07-15` works when one log matches. An ambiguous prefix fails and lists the candidates.

`eve logs` prints only records, with no path banner on either stream, so `eve logs 2>&1 | jq -c .` always parses. Find ids and paths with `eve logs list`; `--json` emits an array with `id`, `path`, `startedAt`, and `sizeBytes`.

`eve logs --events` reads session events (`session.started`, `turn.settled`, content deltas, …) from the local workflow store (`.eve/.workflow-data`). It interleaves them by timestamp as `source: "event"` records by the log's time window (its start through the next log's start); in-memory `eve dev` sessions are not written to that store.

Each log has a `.dump` sibling with environment diagnostics and session stats as one JSON document. `eve logs --dump` prepends it to the log body, producing a JSON value stream (`eve logs --dump | jq -c .`) to attach to an issue. When a log has no dump, the flag does nothing.

## `eve traces`

```bash
eve traces list              # list traces, most recent first
eve traces list --json       # emit machine-readable trace summaries
eve traces show         # show the most recent span tree
eve traces show <trace> # show one span tree
eve traces --verbose       # expand every span with all attributes and events
eve traces --json          # dump the full trace as JSON
```

`eve traces` reads the trace store under `.eve/traces/v1`, so `eve dev` need not be running. It accepts a full trace id, a `gen_ai.conversation.id`, or an unambiguous prefix of either. Malformed trace files don't hide valid spans from the same trace.

Span rows show `↑input`/`↓output` token counts, gateway cost, and the tool name for `execute_tool` spans when recorded. The header lists the trace's models, sums token usage and cost from step spans, and counts error spans. `--json` prints the same records, one object per selected trace. `--verbose` expands each span with:

- Its status, error message, timing, and ids.
- Every attribute, with prompts, responses, and tool payloads shown as transcripts or pretty-printed JSON.
- Every span event, with its offset from span start.

Each root agent turn starts a new trace. With local caller trace context, the first turn of a local subagent joins the caller's trace as a child of the dispatch span. A remote child starts a separate root trace and links its first turn to the dispatch with `eve.link.type=agent.dispatch`. Later child turns start new traces. Related sessions share a `gen_ai.conversation.id`, and `agent.subagent.name` identifies the subagent. Pass the conversation ID to show all related traces, oldest first. A turn keeps one trace even when its worker is replaced.

Each workflow tool call has one `execute_tool <tool>` span. The first turn of each local session that the tool opens with `ctx.agent` is a child of that span. A remote session links to the span from its own trace. A `ctx.agent` call has no separate dispatch span; only agent execution uses `invoke_agent`.

Outbound MCP `tools/call` requests add MCP semantic attributes to the matching `execute_tool` span, or create a `CLIENT` `tools/call <tool>` span when there is none. Each `tools/list` discovery has a `CLIENT` span. eve injects configured OpenTelemetry propagation fields into MCP `params._meta`. It skips injection, and sends the request unchanged, when the JSON-RPC body exceeds 1 MiB or the propagation metadata exceeds 8 KiB. It removes its audience and session-lineage baggage before forwarding, and keeps the content-capture policy local.

A call through `eve__tool` or `eve__skill` is traced like a direct call to the entry it names. Its `execute_tool` span carries that entry's name and input, such as `execute_tool linear__list_issues`. A skill load has an `execute_tool eve:load-skill` span. The AI SDK's own tracing channel, which eve doesn't filter, still reports the `eve__tool` or `eve__skill` call.

A turn's root `invoke_agent` span is written when the turn ends, so a running turn shows only its steps.

Model, `execute_tool`, and memory spans retain their content by default. Set `EVE_TRACES_CONTENT=off` to omit system prompts, prompt messages, and response text for models; call arguments and results for tools; and recalled memory records. Each captured value is capped at 32 KB. When a model call's prompt messages exceed the cap, the oldest are dropped first and `agent.input.messages.omitted` records how many.

Step spans carry token counts under `agent.usage.*`, and cost when Vercel AI Gateway served the call. Model spans also expose `gen_ai.usage.*` counters. The CLI sums step-level counters only, so totals aren't counted twice.

### Retention

eve prunes the store as turns write traces, when a session finishes, and when the dev server starts. Pruning evicts the oldest traces past the bounds below. It keeps active traces, the newest traces, and anything written in the last five minutes, so the store can exceed its size budget. An open conversation doesn't pin its completed turns' traces. Set the bounds in `.env.local`, which `eve dev` loads automatically; each accepts `off`.

| Variable                     | Default              | Effect                                                                                            |
| ---------------------------- | -------------------- | ------------------------------------------------------------------------------------------------- |
| `EVE_TRACES`                 | on                   | `off` stops writing traces and stops pruning                                                      |
| `EVE_TRACES_CONTENT`         | on                   | `off` omits model prompt/response, tool input/output, and memory-record attributes on local spans |
| `EVE_TRACES_MAX_AGE_MS`      | `604800000` (7d)     | Age after which a trace may be evicted                                                            |
| `EVE_TRACES_MAX_TOTAL_BYTES` | `536870912` (512 MB) | Size budget for the whole store                                                                   |
| `EVE_TRACES_RETAIN_COUNT`    | `20`                 | Newest traces kept regardless of age or size                                                      |
