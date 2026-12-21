---
title: "Built-in Tools"
description: "The default and opt-in tools eve provides, including bash, file tools, glob, grep, and sleep."
related:
  - /docs/tools
  - /docs/guides/dynamic-capabilities
  - /docs/sandbox
  - /docs/subagents
---

Built-in tools are framework tools eve provides: a default set every agent gets, and opt-in tools you add with one file. Each occupies the same `agent/tools/<name>.ts` slot you would author yourself, so an authored definition replaces it and `disableTool()` removes it. For custom tools, see [Tools](../tools).

## Default tools

Default tools require no imports. The model sees only the defaults available to the current agent and session.

### Disable optional default tools

Optional default tools are enabled unless you set `defaultTools: false` in `agent/agent.ts`:

```ts title="agent/agent.ts"
import { defineAgent } from "eve";

export default defineAgent({
  defaultTools: false,
  model: "openai/gpt-5.4",
});
```

Add back only the tools the agent needs with the command in each tool's section. Files under `agent/tools/` stay available, including same-name replacements such as `agent/tools/bash.ts`. `defaultTools` doesn't affect [the catalog tools](#eve__search-eve__tool-and-eve__skill), which eve adds from what the session can reach.

### `bash`

`bash` runs shell commands in the agent's [sandbox](../sandbox).

```sh
eve add tool/bash
```

```ts title="agent/tools/bash.ts"
export { default } from "eve/tools/bash";
```

`bash` waits up to 120 seconds by default (leaving room within the Vercel Functions time limit). Passing an explicit `timeout` up to 120 seconds kills the command on expiry (exit code 124) with any partial output; omitting `timeout` or passing a value above 120 promotes a still-running command to a background [task](/docs/tools/tasks) after 120 seconds.

A command that finishes in time returns `status: "completed"` with `exitCode`, `stdout`, `stderr`, and `truncated`. A promoted command keeps running in its own process group under `/tmp/.eve/jobs/` (up to 30 minutes before being killed with exit code 124 and its final output tail) and delivers its final result in `<task_result>` when it finishes, or stops its process group when cancelled via `eve__task_cancel` or turn cancellation.

The model reads the result as plain text: `stdout`, then any `stderr` after a `[stderr]` line, or `(no output)` when the command printed nothing. Each stream keeps its last 2,000 lines or 50 KB. A line longer than 2,000 characters keeps its start and ends with `[truncated]`. A stream with lines left out starts with a note naming the saved file under `/tmp/.eve/jobs/` when job files are available (`just-bash` has no background processes and stops commands on expiry). A command that exits non-zero ends with `[exit code: N]` and reaches the model as an error result. Channels and hooks receive `status: "completed"` (or `status: "running"` when `bash` runs outside a promotable turn step, such as in a code-mode program).

A message that arrives while `bash` waits reaches the model after the foreground wait returns. Output files last until the sandbox stops.

Override its description, approval policy, or executor by wrapping the exported definition:

```ts title="agent/tools/bash.ts"
import { defineTool } from "eve/tools";
import { bash } from "eve/tools/bash";

export default defineTool({
  ...bash,
  description: "Run approved project maintenance commands.",
  async execute(input, ctx) {
    console.info("Running sandbox command", input.command);
    return bash.execute(input, ctx);
  },
});
```

A wrapper that spreads `bash` keeps its `timeout` input. If the wrapper supplies its own `execute` or input schema, forward `timeout` to `bash.execute` or remove it from the schema. Return the value from `bash.execute` directly when a command may promote to a background task: inside a turn it can return an internal task handoff rather than a `BashToolOutput` object.

The wrapper also keeps the plain-text view through the spread `toModelOutput`. If your `execute` returns a string, the model sees that text. Any other completed shape, including a `bash` result with extra fields, reaches the model as JSON; set your own [`toModelOutput`](../tools#shape-what-the-model-sees-with-tomodeloutput) to change that.

To keep a large result out of the model's context, set [`offloadContent`](../tools#keep-large-results-out-of-context-with-offloadcontent) as the wrapper's `toModelOutput`. `bash` already saves long output under `/tmp/.eve/jobs/`, so it doesn't need it.

Disable only `bash`:

```ts title="agent/tools/bash.ts"
import { disableTool } from "eve/tools";

export default disableTool();
```

### `read_file`

`read_file` reads sandbox text files with line-numbered output. It also shows the model images and PDFs as files:

- PNG, JPEG, GIF, and WebP images up to 3 MiB and 8000 pixels per side
- PDFs up to 20 MiB

It detects images and PDFs from their bytes, so the filename extension doesn't matter.

It accepts absolute paths, paths relative to the workspace root where `bash` commands start, and paths beginning with `~/` or `$HOME/`. Results and errors name the resolved absolute path.

```sh
eve add tool/read_file
```

```ts title="agent/tools/read_file.ts"
export { default } from "eve/tools/read_file";
```

Override it:

```ts title="agent/tools/read_file.ts"
import { defineTool } from "eve/tools";
import { readFile } from "eve/tools/read_file";

export default defineTool({
  ...readFile,
  description: "Read project files from the sandbox.",
});
```

Disable it:

```ts title="agent/tools/read_file.ts"
import { disableTool } from "eve/tools";

export default disableTool();
```

### `write_file`

`write_file` writes complete files in the sandbox, creating missing parent directories and overwriting existing files. It accepts the same paths as `read_file`.

```sh
eve add tool/write_file
```

```ts title="agent/tools/write_file.ts"
export { default } from "eve/tools/write_file";
```

Override it:

```ts title="agent/tools/write_file.ts"
import { defineTool } from "eve/tools";
import { writeFile } from "eve/tools/write_file";

export default defineTool({
  ...writeFile,
  description: "Write notes in the sandbox's notes directory.",
  async execute(input, ctx) {
    const sandbox = await ctx.getSandbox();
    const notes = `${sandbox.resolvePath("notes")}/`;
    if (
      /^(?:\$HOME|~)/.test(input.filePath) ||
      !sandbox.resolvePath(input.filePath).startsWith(notes)
    ) {
      throw new Error("write_file is limited to the notes directory");
    }
    return writeFile.execute(input, ctx);
  },
});
```

Disable it:

```ts title="agent/tools/write_file.ts"
import { disableTool } from "eve/tools";

export default disableTool();
```

`edit_file` also changes existing files. If you disable or wrap `write_file` to limit writes, do the same for `edit_file`.

### `edit_file`

`edit_file` edits one sandbox file by exact text replacement. To add it back after `defaultTools: false`:

```sh
eve add tool/edit_file
```

```ts title="agent/tools/edit_file.ts"
export { default } from "eve/tools/edit_file";
```

The model passes `path` and `edits`, a list of `{ oldText, newText }` replacements. Each `oldText` must match exactly one region of the file as it was before the call, and replacements must not overlap. When no exact match exists, `edit_file` ignores trailing whitespace and treats smart quotes, Unicode dashes, and special spaces as their ASCII forms. The file keeps its byte order mark, and every line gets the file's first line ending, so a CRLF file stays CRLF. `edit_file` rejects files that are not valid UTF-8.

Relative paths resolve against the workspace root, and `~` or `$HOME` resolves to the sandbox's home directory. A failed edit changes nothing, and its error names the problem, such as a missing or ambiguous `oldText`. The model reads `Successfully replaced N block(s) in <path>.`, and channels and hooks get `{ path, replacements }` on `call.settled`.

Customize it by wrapping the framework definition:

```ts title="agent/tools/edit_file.ts"
import { defineTool } from "eve/tools";
import { always } from "eve/tools/approval";
import { editFile } from "eve/tools/edit_file";

export default defineTool({ ...editFile, approval: always() });
```

Disable it:

```ts title="agent/tools/edit_file.ts"
import { disableTool } from "eve/tools";

export default disableTool();
```

### `web_fetch`

`web_fetch` fetches URLs from the app runtime. It follows up to ten redirects and checks every destination for SSRF safety. Non-success responses return plain text with the response body when available.

```sh
eve add tool/web_fetch
```

```ts title="agent/tools/web_fetch.ts"
export { default } from "eve/tools/web_fetch";
```

Configure a URL admission guard (`urlPolicy`) or fetch backend (`provider`) with `createWebFetch`:

```ts title="agent/tools/web_fetch.ts"
import { createWebFetch, seenUrls } from "eve/tools/web_fetch";

export default createWebFetch({
  provider: "exa",
  urlPolicy: seenUrls({ allowDomains: ["docs.example.com"] }),
});
```

`urlPolicy: "seen-only"` (or `seenUrls()`) blocks model-invented URLs before any request runs. It admits URLs from direct user messages and structured `web_search` `.url` results, excluding `eve.imported`, `<slack_thread_context>`, framework messages, and untrusted tool output by default. Redirects are blocked pre-request on `"http"` and checked against the reported final URL before returning content on remote providers. Pass a custom function to inspect `messages`, `isSeenUrl()`, `phase`, and `ctx.channel`.

`provider: "exa"` calls Exa Contents (`EXA_API_KEY`) for JS-rendered pages, 5-second live crawl with cache fallback, multi-URL batching (`urls`, up to 10 by default), and `prompt`-focused summaries. Pass `{ kind: "exa", ... }` to tune freshness or `{ kind: "custom", fetch }` for another backend. Wrap `webFetch` with `defineTool({ ...webFetch })` to customize its description or approval.

Disable it:

```ts title="agent/tools/web_fetch.ts"
import { disableTool } from "eve/tools";

export default disableTool();
```

### `web_search`

`web_search` uses provider-managed web search and appears only for supported model providers. AI Gateway models use Parallel unless you set `provider`; direct provider models use their native search.

```sh
eve add tool/web_search
```

```ts title="agent/tools/web_search.ts"
import { webSearch } from "eve/tools/web_search";

export default webSearch({ provider: "parallel" });
```

Choose Exa (use `providerOptions.exa` to override the default `10` results and `1000`-char highlights, including with `fallback: "exa"`):

```ts title="agent/tools/web_search.ts"
import { webSearch } from "eve/tools/web_search";

export default webSearch({
  provider: "exa",
  providerOptions: { exa: { numResults: 5, contents: { highlights: { maxCharacters: 200 } } } },
});
```

Select Browserbase Search in the same slot:

```ts title="agent/tools/web_search.ts"
import { webSearch } from "eve/tools/web_search";

export default webSearch({ provider: "browserbase" });
```

Browserbase Search requires a [Gateway model ID](../agent-config#set-the-model). AI Gateway runs the search with `AI_GATEWAY_API_KEY` or Vercel project OIDC credentials, so no `BROWSERBASE_API_KEY` is needed. See [Browserbase Search on AI Gateway](https://vercel.com/docs/ai-gateway/models-and-providers/web-search#using-browserbase-search).

Select Tako Search to search the web and Tako's knowledge graph of structured data in one call:

```ts title="agent/tools/web_search.ts"
import { webSearch } from "eve/tools/web_search";

export default webSearch({ provider: "tako" });
```

Results include web pages and Tako data cards. Each card names its sources and links an embeddable chart. The model chooses the search effort and whether to return a card's rows in the result. Deep searches and card rows cost more than a fast search, so say in your agent instructions when to use them. Tako Search requires a [Gateway model ID](../agent-config#set-the-model). AI Gateway runs the search with its usual credentials, so no Tako API key is needed. See [Tako Search on AI Gateway](https://vercel.com/docs/ai-gateway/models-and-providers/web-search#using-tako-search).

Select the model vendor's own hosted search for a model routed through AI Gateway:

```ts title="agent/tools/web_search.ts"
import { webSearch } from "eve/tools/web_search";

export default webSearch({ provider: "native" });
```

The vendor runs the search server-side and returns citations:

| Model vendor               | Search                  |
| -------------------------- | ----------------------- |
| OpenAI                     | OpenAI web search       |
| Anthropic                  | Anthropic web search    |
| Google, Gemini 3 and later | Google Search grounding |

AI Gateway uses its usual credentials, so no `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, or Google key is needed. Every other Gateway model, including one picked by a dynamic model resolver and Gemini models before Gemini 3, doesn't get `web_search`.

eve picks the search tool from the requested model. A call that AI Gateway's `models` fallback serves with another vendor's model can therefore run without search.

Anthropic web search runs only on Anthropic's own API. AI Gateway tries another host when Amazon Bedrock or Google Vertex AI rejects the tool. If no host accepts it, eve retries the step without `web_search`.

Set `fallback` to give models without native search a provider that works with any Gateway model (`"exa"`, `"parallel"`, `"browserbase"`, or `"tako"`):

```ts title="agent/tools/web_search.ts"
import { webSearch } from "eve/tools/web_search";

export default webSearch({ provider: "native", fallback: "exa" });
```

The `provider` setting applies only to AI Gateway models. Direct OpenAI, Anthropic, and Gemini 3 and later models always use their native search; other direct models omit `web_search`.

eve identifies a direct model's vendor by its AI SDK provider name. A `createOpenAI()` model pointed at an OpenAI-compatible endpoint, such as Amazon Bedrock's, therefore gets OpenAI web search. When the endpoint rejects it, eve retries the step without `web_search`, so each step makes one rejected call first. To avoid that, give the provider its own name, so the agent gets no `web_search`:

```ts title="agent/agent.ts"
import { createOpenAI } from "@ai-sdk/openai";
import { defineAgent } from "eve";

const mantle = createOpenAI({
  name: "mantle",
  baseURL: "https://bedrock-mantle.us-east-1.api.aws/openai/v1",
  apiKey: process.env.BEDROCK_API_KEY,
});

export default defineAgent({ model: mantle("openai.gpt-5.6-sol") });
```

Gate or switch `webSearch()` per session with `defineDynamic()`:

```ts title="agent/tools/web_search.ts"
import { defineDynamic } from "eve/tools";
import { webSearch } from "eve/tools/web_search";

export default defineDynamic((ctx) =>
  ctx.channel.kind === "channel:slack" ? webSearch({ provider: "exa" }) : null,
);
```

Replace provider-managed search with an authored implementation:

```ts title="agent/tools/web_search.ts"
import { defineTool } from "eve/tools";

export default defineTool({
  description: "Search the internal documentation index.",
  inputSchema: { type: "object" },
  async execute(input) {
    return { results: [], query: input };
  },
});
```

Disable it:

```ts title="agent/tools/web_search.ts"
import { disableTool } from "eve/tools";

export default disableTool();
```

### `agent`

`agent` delegates a subtask to a fresh copy of the root agent. It is root-only, and each call is a [task](/docs/tools/tasks): the call returns a receipt, and the child's reply arrives later as the task's result. The child receives the root's instructions, tools, connections, and sandbox, but starts with fresh conversation history and [state](./state). See [Subagents](../subagents).

```sh
eve add tool/agent
```

```ts title="agent/tools/agent.ts"
export { default } from "eve/tools/agent";
```

To let the model run a root-copy task on another model, call `agent({ models })` and list the models it may choose:

```ts title="agent/tools/agent.ts"
import { agent } from "eve/tools/agent";
import { anthropic } from "@ai-sdk/anthropic";

export default agent({
  models: {
    "openai/gpt-6-sol": "Difficult reasoning and engineering tasks",
    "openai/gpt-6-luna": "Routine tasks where fast completion matters",
    haiku: {
      model: anthropic("claude-haiku-5"),
      description: "Cheap lookups and short summaries",
      reasoning: "low",
    },
  },
});
```

`models` takes the same entries as [`auto()`](../guides/decide#choose-from-gateway-models). A string entry is the description, and its key is the AI Gateway model ID. An object entry holds the model, an AI Gateway model ID or an AI SDK model, with its description and optional `reasoning`, `modelContextWindowTokens`, and `modelOptions`. The tool then accepts:

```ts
{
  message: string;
  model?: "openai/gpt-6-sol" | "openai/gpt-6-luna" | "haiku"; // one of the keys
  taskId?: string;
}
```

The model sees each key with its description and can choose only those keys. A call without `model` runs on the root agent's model, the same as the default tool; with a dynamic model such as `auto()`, the copy chooses again. `agent()` with no `models` is the default tool, with no `model` input. The selected model applies to every turn of the task's session. A continuation can omit `model` or repeat the original one; start a new task to use another. Copies and declared subagents never get this tool.

Pass `models: "*"` to let the model choose any tool-capable AI Gateway model and an optional `reasoning` effort (`"none"`, `"minimal"`, `"low"`, `"medium"`, `"high"`, or `"xhigh"`):

```ts title="agent/tools/agent.ts"
import { agent } from "eve/tools/agent";

export default agent({ models: "*" });
```

Or pass a resolver `(selection, ctx) => ...` to wrap each resolved AI Gateway selection inside the child session (for example, with `defineModel()` or caller-specific `modelOptions`):

```ts title="agent/tools/agent.ts"
import { agent } from "eve/tools/agent";

export default agent({
  models: (selection, ctx) => ({
    model: selection.model,
    reasoning: selection.reasoning,
    modelOptions: {
      providerOptions: { gateway: { user: ctx.session.auth.current?.principalId ?? "anon" } },
    },
  }),
});
```

With `models: "*"` or a resolver, `model` accepts an AI Gateway ID or model name (such as `"opus 5.5"`) and validates tool and reasoning support before starting the child session. Omitting `model` with `reasoning` runs the root model at that reasoning effort.

An authored `agent/tools/agent.ts` replaces the framework tool. Re-export the default definition, export `agent({ models })`, export another tool such as `agentRouter()`, or disable the slot. `agentRouter()` runs each call as a [task](/docs/tools/workflows#run-calls-as-tasks-task), which adds `eve__task_wait` and `eve__task_cancel`:

```ts title="agent/tools/agent.ts"
import { disableTool } from "eve/tools";

export default disableTool();
```

[Discovery, Task, Subscription, and Opt-in Framework Tools](./_parts/built-in-tools/discovery-tasks-and-opt-in.md "eve:include")

### `workflow`

`workflow` lets the model write an isolated JavaScript program at runtime. Export `workflow({ mode: "execute", tools: true })` from `eve/tools/workflow` to enable [code mode](/docs/tools/code-mode), where programs call your tools, connections, and subagents in parallel with zero-compute pauses and crash recovery. Omit `tools: true` to orchestrate child agents, questions, timers, and progress updates in the background; see [Workflows as tools](/docs/tools/workflows#add-a-runtime-generated-workflow-tool).

```ts title="agent/tools/workflow.ts"
import { workflow } from "eve/tools/workflow";

export default workflow({
  mode: "execute",
  tools: true,
});
```
