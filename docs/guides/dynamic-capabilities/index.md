---
title: "Dynamic Capabilities"
description: "Compute models, subagents, connections, tools, skills, and instructions from the session with defineDynamic."
---

`defineDynamic(fn)` builds a model, subagent, connection, tool, skill, or instructions from the caller, the conversation, or external data. The function returns the definition, or `null` to leave it out. Import `defineDynamic` from `eve` or from the entry point of what you define, such as `eve/tools`.

eve runs the function before every ordinary model call, including when a turn continues after steering, a sign-in, or an approval. It doesn't run for compaction's summary call or `auto()`'s routing call. Introspection reads the values it last returned.

Because the function runs before every model call, not once per turn, a turn with 20 model calls runs it 20 times. Wrap every network request, database query, API call, and sandbox read in [`ctx.memo`](#context-and-memoization). Outside a memo, each of those calls adds its latency to every model call and counts against the service's rate limits every time. Choose the memo key for how long the result should stay fixed; see [Choose a lifetime](#choose-a-lifetime).

The module's top-level code runs at build time and at runtime, so keep caller-specific work inside the function. See [Authored module lifecycle](/docs/reference/typescript-api#authored-module-lifecycle).

## Context and memoization

Every dynamic function receives:

| Field                     | Contents                                                                                                                                             |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ctx.session`             | Session ID, authenticated caller and initiator, and optional schedule and predecessor.                                                               |
| `ctx.session.parent`      | In a delegated session: the parent session, its turn, the call that opened this session, and `rootSessionId`. Absent in a root session.              |
| `ctx.channel`             | Channel kind, continuation token, and metadata. Narrow typed metadata with `isChannel`.                                                              |
| `ctx.conversation`        | Where the conversation happens: its audience and, when the channel reports one, its [space](/docs/channels#spaces).                                  |
| `ctx.view`                | Read-only view of the session so far. Read it with selectors from `eve/events`, such as `turns(ctx.view)`.                                           |
| `ctx.turn`                | Latest turn, with its ID, input, and status; `null` before the first turn.                                                                           |
| `ctx.now`                 | Time of the latest recorded session event, as a `Date`.                                                                                              |
| `ctx.model.id`            | Selected model ID. Unavailable inside the `model` field, before the model is chosen.                                                                 |
| `await ctx.messages()`    | The conversation so far, assembled only when you call it.                                                                                            |
| `await ctx.memo(key, fn)` | A saved JSON result for a key.                                                                                                                       |
| `await ctx.getSandbox()`  | The session's sandbox, started on first use. Unavailable inside the `model` field. Call it inside a memo; see [Read the sandbox](#read-the-sandbox). |

For session state inside a dynamic function, query `ctx.view` with selectors from `eve/events` instead of reconstructing it yourself. See [Session views & selectors](/docs/concepts/session-views-and-selectors).

Before a model call, `ctx.messages()` includes the task results and `[Tasks]` note that call will receive. A dynamic model can react to a background task's result in the same step, without waiting for another call.

For each call, eve prepares task results once with the tool definitions available before dynamic functions run. Those functions configure the upcoming model and tools without changing the prepared task results. If a dynamic function fails, pending results remain available for a later call.

Code outside a memo runs every time eve runs the function. Put a fetch or decision inside a memo when its answer should stay fixed for a key:

```ts title="agent/tools/query.ts"
import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";
import { listTables, runReadOnly } from "../lib/warehouse";

export default defineDynamic(async (ctx) => {
  const tables = await ctx.memo(ctx.session.id, listTables);
  return Object.fromEntries(
    tables.map((table) => [
      table.name,
      defineTool({
        description: `Query ${table.name}. Columns: ${table.columns.join(", ")}`,
        inputSchema: z.object({ sql: z.string() }),
        execute: ({ sql }) => runReadOnly(table.name, sql),
      }),
    ]),
  );
});
```

After a cold start, eve runs the function again. The memo returns the saved tables without querying the database, and ordinary code rebuilds the tools and their callbacks.

### Choose a lifetime

| Key                    | Observation runs                            |
| ---------------------- | ------------------------------------------- |
| No memo                | Every run of the function                   |
| `ctx.turn?.id ?? null` | Once per turn                               |
| `ctx.session.id`       | Once per session, until a deployment change |
| A caller or tenant ID  | When that key changes                       |

The key sets a lifetime, not a dependency list. A change in context that the callback reads doesn't clear a saved result.

### Memo rules

- Keys compare as canonical JSON. A top-level `undefined` key means `null`; `undefined` inside a key is rejected. Use `tenantId ?? null` to represent a missing value explicitly. A key is at most 64 KB and a result at most 1 MB. Save plain JSON, not clients, functions, dates, or schemas.
- Each definition or hook retains at most 4 MB of memo JSON, including keys. Memoize a collection rather than each row, and keep IDs instead of whole records.
- Identity for plain `ctx.memo(key, fn)` keys includes the session and mounted definition, so separate files do not share plain memo results. Use `defineNamespace(name)` as the key or tuple head to share a memo across files and hooks.
- Give multiple memos distinct keys, usually tuples such as `["tables", tenantId]` and `["flags", ctx.turn?.id ?? null]`. Reusing a key in one run of the function throws.
- eve keeps only the keys that the latest successful run used. A skipped branch loses its saved results; returning to it runs the callback again.
- A failing memo keeps no result. Successful memos survive a later error in the definition if they fit alongside its earlier memo results. If they don't fit within 4 MB, eve keeps the earlier results, and the new memos run again next time.
- Deployment changes discard memos. Memos are a cache, not a record of side effects.
- Memos can run concurrently with `Promise.all`, but cannot nest. Await every memo before returning.
- Memo results are saved privately with the session and never appear on the stream.
- Key a dynamic tool's memos on the turn or the session. If a key changes within a turn, such as a key on a call ID, eve can refuse an approved call to the tool after a restart, and the model has to request the call again.

A memo callback receives `{ idempotencyKey, abortSignal }`. Pass `idempotencyKey` to an external service that supports idempotency, because an interrupted step can run again before eve saves its result. The key is stable per session, definition, and memo key. It repeats when a deployment change or skipped branch runs the memo again, so send your own key when a run needs a fresh response. Perform side effects in [hooks](/docs/guides/hooks) or tool execution, not while computing a definition.

### Share a memo across files

When multiple dynamic files or hooks need the same lookup, define a shared namespace with `defineNamespace(name)` from `eve` and pass it as the key (`ctx.memo(ns, fn)`) or as the first element of a tuple key (`ctx.memo([ns, tenantId], fn)`):

```ts title="agent/lib/workspace.ts"
import { defineNamespace, type DynamicModelContext } from "eve";
import { db } from "./db";

export const workspace = defineNamespace("workspace");

export function getWorkspace(ctx: DynamicModelContext, tenantId: string) {
  return ctx.memo([workspace, tenantId], () => db.getWorkspace(tenantId));
}
```

```ts title="agent/tools/crm.ts"
import { defineDynamic } from "eve/tools";
import { getWorkspace } from "../lib/workspace";

export default defineDynamic(async (ctx) => {
  const tenantId = ctx.session.auth.current?.attributes.tenantId;
  if (!tenantId) return null;
  const ws = await getWorkspace(ctx, tenantId);
  return {/* build tools from ws */};
});
```

Every dynamic file and hook that calls `ctx.memo([workspace, tenantId], fn)` in the same session shares one cached JSON entry, and concurrent calls for the same key collapse into a single execution of `fn`. You can compose the same namespace with different lifetimes or subkeys, such as `[workspace, "flags", ctx.turn?.id]`. Shared keys stay kept while at least one consumer still references them and are pruned once every consumer stops using them. Names starting with `eve.` or `eve:` are reserved.

### Read the sandbox

`ctx.getSandbox()` returns the session's sandbox, the same handle tools and hooks get. eve runs a dynamic function before every model call, so a sandbox call outside a memo makes every model call wait for the sandbox, and the first one waits for the sandbox to start. Read the sandbox inside a memo, keyed on something in the session that changes when the files might have changed.

This instruction reads the repository's `AGENTS.md` once after each completed `checkout` call:

```ts title="agent/instructions/repo-guidelines.ts"
import { calls } from "eve/events";
import { defineDynamic, defineInstructions } from "eve/instructions";

export default defineDynamic(async (ctx) => {
  const checkout = calls(ctx.view, { name: "checkout" })
    .filter((call) => call.state === "completed")
    .at(-1);
  if (!checkout) return null;
  const guidelines = await ctx.memo(["agents-md", checkout.callId], async () => {
    const sandbox = await ctx.getSandbox();
    return sandbox.readTextFile({ path: "AGENTS.md" });
  });
  return guidelines ? defineInstructions({ content: guidelines, role: "user" }) : null;
});
```

Reading `ctx.view` doesn't touch the sandbox, so the function starts no sandbox before the first checkout, and reads the file once per checkout after that. A run after a cold start reuses the saved result instead of reading the sandbox again. The memo doesn't notice later edits to the file, such as a `bash` or `write_file` call; add those calls to the key when edits matter.

Return content read from the sandbox as a user instruction. It comes from the workspace rather than from the agent's own instructions, and a user instruction joins the conversation only when its content changes, which keeps the prompt cached.

## Dynamic models

The agent's `model` field accepts a dynamic function that returns a model ID, a provider instance, a [`defineModel` value](/docs/agent-config#run-the-model-on-each-persons-credential) with its own `auth`, or a selection containing `model` and optional model settings. A missing or invalid model fails the turn. `ctx.model` is unavailable here.

```ts title="agent/agent.ts"
import { defineAgent, defineDynamic } from "eve";

export default defineAgent({
  model: defineDynamic(async (ctx) => {
    const hasImage = (await ctx.messages()).some((message) => {
      if (message.role === "user" && Array.isArray(message.content)) {
        return message.content.some(
          (part) =>
            part.type === "image" || (part.type === "file" && part.mediaType.startsWith("image/")),
        );
      }
      if (message.role === "tool") {
        return message.content.some(
          (part) =>
            part.type === "tool-result" &&
            part.output.type === "content" &&
            part.output.value.some(
              (item) => item.type === "file" && item.mediaType.startsWith("image/"),
            ),
        );
      }
      return false;
    });
    return hasImage ? "google/gemini-3.5-flash" : "zai/glm-5.2";
  }),
});
```

Inspect `role === "tool"` results in addition to user messages, because `read_file` and tools using `toolOutputPart.file()` return images inside `tool-result` content outputs. Changing models can reduce prompt-cache reuse. Use a session- or turn-keyed memo for a decision that should stay fixed. See [Choose the model dynamically](/docs/agent-config#choose-the-model-dynamically).

## Dynamic subagents

A declared subagent's `agent.ts` can return a child configuration or `null`:

```ts title="agent/subagents/finance/agent.ts"
import { defineAgent, defineDynamic } from "eve";

export default defineDynamic((ctx) =>
  ctx.session.auth.current?.attributes.plan === "enterprise"
    ? defineAgent({ description: "Analyze financial data.", model: ctx.model.id })
    : null,
);
```

The child's tools, instructions, skills, and nested subagents still build from the filesystem; the returned config supplies runtime settings. A local child config requires a string model ID. Put build settings such as `build.externalDependencies` on the root agent, because build and Workflow world settings can't be chosen at runtime.

A single-file remote subagent returns `defineRemoteAgent(...)` or `null`. Compute the URL string in the function. Credentials can use memo results, and later requests to the same child rebuild them from the session as it was when the child opened. See [Dynamic remote agents](/docs/guides/remote-agents#dynamic-remote-agents) for the rebuild rules.

Hiding a subagent doesn't authorize anything: sensitive child tools still need authorization and approval checks.

## Dynamic connections

Return a `defineMcpClientConnection(...)`, a `defineOpenAPIConnection(...)`, a map of definitions, or `null`. Select accounts and endpoints from authenticated identity or application-owned data, not untrusted conversation URLs.

```ts title="agent/connections/accounts.ts"
import { defineDynamic, defineMcpClientConnection } from "eve/connections";
import { listEnabledAccounts, mintAccountToken } from "../lib/accounts";

export default defineDynamic(async (ctx) => {
  const principal = ctx.session.auth.current;
  if (principal?.principalType !== "user") return null;
  const accounts = await ctx.memo(principal, () => listEnabledAccounts(principal));
  return Object.fromEntries(
    accounts.map((account) => [
      account.slug,
      defineMcpClientConnection({
        url: "https://mcp.cloud.example.com",
        description: account.label,
        instanceKey: account.accountId,
        auth: {
          principalType: "user",
          getToken: ({ principal }) => mintAccountToken(principal, account),
        },
      }),
    ]),
  );
});
```

The memo saves account metadata, not tokens; auth and header callbacks run when needed. Set `instanceKey` to a stable, non-secret account identifier, and change it when the endpoint, account, or auth provider changes. eve rejects a waiting sign-in callback if its connection's name, URL, or `instanceKey` changed.

Dynamic connections take the same filtering, provided arguments, and approval options as static [MCP](/docs/connections/mcp) and [OpenAPI](/docs/connections/openapi) connections. Each run refreshes connection callbacks and may replace clients, so don't rely on a dynamic MCP protocol session surviving between model calls. Models discover connection tools through `eve__search` and call them through `eve__tool`.

[Dynamic Tools, Skills, and Instructions](./_parts/dynamic-capabilities/tools-skills-instructions.md "eve:include")

## Errors and recovery

An unhandled error in a dynamic function or memo fails the turn with `REACTION_FAILED`. Catch optional work and return `null` when it should contribute nothing. A catch around `await ctx.memo(...)` leaves the failure uncached, so a later run tries it again. A catch inside the memo that returns `null` caches that `null` for the key's lifetime. A failed turn's input is not replayed.

With `EVE_LOG_LEVEL=debug`, eve logs each memo run with its file, key digest, reason (`new key` or `deployment change`), and duration, and whether each run's value changed. Logs never include the key. The digest is an unsalted hash, so someone who can guess a key, such as a tenant ID, can confirm it against the digest.

## What to read next

- [Hooks](/docs/guides/hooks) for effects and cancellation
- [Subagents](/docs/subagents) and [Remote agents](/docs/guides/remote-agents)
- [Connections](/docs/connections), [Tools](/docs/tools), and [Skills](/docs/skills)
- [State](/docs/concepts/state) for durable application state
- [Memory](/docs/memory) for cross-session recall and provider tools
