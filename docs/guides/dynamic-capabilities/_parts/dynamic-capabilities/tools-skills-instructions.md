## Dynamic tools

Return a single `defineTool(...)`, a map of tools, or `null`. Executors receive the same `ToolContext` as static tools, including `ctx.getToken` and `ctx.requireAuth`. Validators, including refinements and transformations, and an `endsTurn` function run as they do on a static tool.

When gating a tool behind a permission or feature check, define the tool at module scope and memoize the check by caller or tenant:

```ts title="agent/tools/billing.ts"
import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";
import { hasBillingAccess, readBillingStatus } from "../lib/billing";

const billingStatus = defineTool({
  description: "Read billing status for an account.",
  inputSchema: z.object({ accountId: z.string() }),
  execute: ({ accountId }) => readBillingStatus(accountId),
});

export default defineDynamic(async (ctx) => {
  const callerId = ctx.session.auth.current?.principalId;
  if (!callerId) return null;
  const allowed = await ctx.memo(["billing", callerId], () => hasBillingAccess(callerId));
  return allowed ? billingStatus : null;
});
```

### Return a workflow tool

A dynamic function can also return a [workflow tool](/docs/tools/workflows), so a tool that waits for a person, a webhook, or a timer is offered only on some calls. Assign the `defineWorkflowTool()` to a top-level `const`, so the build compiles its body, and return that `const`:

```ts title="agent/tools/support.ts"
import { defineDynamic, defineWorkflowTool } from "eve/tools";
import { z } from "zod";

const escalate = defineWorkflowTool({
  description: "Escalate a support case once someone confirms.",
  inputSchema: z.object({ summary: z.string() }),
  async execute({ summary }, ctx) {
    "use workflow";
    return await ctx.ask({ prompt: `Escalate this case? ${summary}` });
  },
});

export default defineDynamic((ctx) =>
  ctx.session.auth.current?.attributes.team === "support" ? { escalate } : null,
);
```

The entry point can also reference a top-level `async function` that starts with `"use workflow"`, in the same module or an imported one. eve compiles an inline body as a top-level function named after the `const` and the entry point, such as `escalate$execute`, so renaming the `const` changes the workflow's ID, as renaming a static tool's entry point does.

A workflow can't read the variables around it, so a `defineWorkflowTool()` created inside the dynamic function, and an entry point without `"use workflow"`, fail the build. An imported entry point is checked when the tool is offered: if it isn't a compiled workflow, the turn fails with an error that names the tool. A call that has started keeps running when a later model call no longer offers the tool, and its result still reaches the turn; while its task runs, the model keeps `eve__task_wait` and `eve__task_cancel`. A task's result that arrives after the function stops returning the tool skips the tool's `toModelOutput`, so the model reads the raw output. Built-in `workflow()` tools from `eve/tools/workflow` can be returned from `defineDynamic()` (including `mode: "execute"` with `tools: true`); other built-in workflow tools, such as `agent({ models })`, only work as static tools, so returning one fails the turn.

### Author replayable callbacks

Build callbacks and schemas with ordinary code. Save observations in memos when a fresh process must rebuild from the same data, because values fetched outside a memo are fetched again. Avoid `Math.random()` and `Date.now()` in declarations unless memoized; use `ctx.now` for commit time.

### Create dynamic tools in a package

Packages can return ordinary `defineTool` values, including callbacks made by factories. Prefer an [extension](/docs/extensions) when distributing a namespaced collection of capabilities.

### Identity and redeploys

A fresh process rebuilds tools from their definitions and saved memo results. A deployment change discards the results and runs the new code. Approved work runs before the functions run for the next model call. Check authorization inside execution when a check must also stop already-approved work.

A call waiting for approval or sign-in runs only if its dynamic tool, connection, or subagent is unchanged. eve compares what the model was offered, a connection's target, or a subagent's selection, plus the memo results its definition used. If any changed, the call returns a tool error saying the tool changed since it was offered, and the model can request it again.

### Naming

A single tool takes the file's slug. A map uses bare keys, with no automatic file prefix: `agent/tools/tenant.ts` returning `{ query, export }` exposes `query` and `export`.

Names use ASCII letters, digits, underscores, and dashes, start with a letter, and contain at most 64 characters. `eve` and the `eve__` prefix are reserved. A connection reserves its name and its `<name>__` prefix, so tools cannot take those names.

### Conflicts

A dynamic connection or skill overrides a static one of the same kind and name. Two dynamic connection definitions can't emit the same name. A tool name belongs to one tool: when a dynamic tool returns the name of a static tool or of another dynamic tool, the first keeps it and eve logs an error for the other. Static tools come first. The same rule applies to duplicate dynamic skill names. To replace a built-in or extension tool, add `agent/tools/<name>.ts` instead. Dynamic tools can't take the names of static workflow tools or subagents. Other invalid results and name conflicts fail the turn.

<span id="events"></span>

### Steering and sign-in

Because eve runs dynamic functions before every model call, they see a steering message or completed sign-in without a new turn. A turn-keyed memo stays fixed until the next turn.

### Execution order

Hooks finish first, then model selection, then instructions, connections, subagents, tools, and skills. Don't depend on the order in which files run; each definition computes its own value.

Because hooks finish first, [state](/docs/concepts/state) a `turn.started` hook writes is what the turn's dynamic functions read, from its first model call on. See [Hooks](/docs/guides/hooks#execution-order).

A tool with `deferred: true` stays out of the model's tool list. It is found with `eve__search` and called with `eve__tool`, like a [static deferred tool](/docs/tools#keep-a-tool-out-of-the-tool-list). When a resolver adds a deferred entry mid-session, eve appends a short context message with its name only (up to 20 per message, then a count), so the model can search the exact name with `eve__search` without breaking the cached prompt prefix. Entries present on the session's first step, or on the first step after compaction, stay unnamed, and an entry that disappears or returns isn't announced again.

## Dynamic skills

Return a `defineSkill(...)`, a map, or `null`. A single skill takes the file slug; map entries use bare keys, with the same name constraints as tools.

```ts title="agent/skills/team_playbook.ts"
import { defineDynamic, defineSkill } from "eve/skills";
import { PLAYBOOKS } from "../lib/playbooks";

export default defineDynamic((ctx) => {
  const team = ctx.session.auth.current?.attributes.team;
  const content = team ? PLAYBOOKS[team] : undefined;
  return content ? defineSkill({ content, description: "The team's playbook." }) : null;
});
```

A skill with only `content` doesn't start a sandbox. A skill with files installs its package in the sandbox, and a changed package replaces the earlier files:

- The model call doesn't wait for the install. A tool or hook that uses the sandbox waits for it.
- If the install fails twice in a row, eve logs a warning and retries on the next model call.
- When the session detects a recreated sandbox, the next run reinstalls the package. A replacement made by a subagent or workflow step sharing the sandbox may go undetected, and then the files aren't rewritten until the package changes.
- Omitting `files` from a skill that stays available keeps its installed files; withdraw the skill to remove them.

`deferred: true` keeps a skill out of the announcement, while leaving it discoverable through `eve__search` and loadable with `eve__skill`.

## Dynamic instructions

Return `defineInstructions({ content, role? })` or `null`. System instructions apply while the function returns them and stay outside history. User instructions join the conversation history only when their content changes:

```ts title="agent/instructions/brief.ts"
import { defineDynamic, defineInstructions } from "eve/instructions";
import { loadBrief } from "../lib/briefs";

export default defineDynamic(async (ctx) => {
  if (!ctx.turn) return null;
  const brief = await ctx.memo(ctx.turn.id, () => loadBrief(ctx.session.auth.current));
  return brief ? defineInstructions({ content: brief, role: "user" }) : null;
});
```

Before a turn's first model call, new user content joins just before the turn's input; mid-turn changes append at the current position. Returning `null` adds nothing and resets content tracking, so returning the earlier content later adds it again, but it doesn't remove earlier history. Unchanged content isn't added again after a deployment, or after a compaction that keeps it in the history; a clear or compaction that removes it adds it again.
