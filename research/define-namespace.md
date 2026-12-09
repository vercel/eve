---
issue: https://github.com/vercel/eve/pull/7474
status: in-progress
last_updated: "2026-12-09"
---

# `defineNamespace`: shared session namespaces across files and capabilities

## Problem

Plain `ctx.memo(key, fn)` keys are isolated per mounted dynamic file. That default is intentional: two unrelated files (or mounted extensions) can both use simple keys like `ctx.session.id`, `ctx.turn?.id`, or `tenantId` without accidentally returning each other's cached values.

However, when several dynamic files or hooks need the same lookup—such as loading a tenant's workspace record from a database—per-file isolation forces each file to run the query independently and persist its own duplicate copy of the JSON result in `DefinitionsState.memos`.

## Proposal

Introduce a small, reusable namespace token: `defineNamespace(name)`.

### 1. Define a namespace and helper in `lib/`

```ts title="agent/lib/workspace.ts"
import { defineNamespace, type DynamicModelContext } from "eve";
import { db } from "./db";

export const workspace = defineNamespace("workspace");

export function getWorkspace(ctx: DynamicModelContext, tenantId: string) {
  return ctx.memo([workspace, tenantId], () => db.getWorkspace(tenantId));
}
```

### 2. Share one lookup across dynamic files and hooks

Every file that calls `getWorkspace(ctx, tenantId)` in the same session hits the same cached entry—and if multiple files evaluate concurrently on a cache miss, their calls collapse into a single execution of `db.getWorkspace(tenantId)`:

```ts title="agent/tools/crm.ts"
import { defineDynamic, defineTool } from "eve/tools";
import { getWorkspace } from "../lib/workspace";

export default defineDynamic(async (ctx) => {
  const tenantId = ctx.session.auth.current?.attributes.tenantId;
  if (!tenantId) return null;
  const ws = await getWorkspace(ctx, tenantId);
  return {
    search_crm: defineTool({
      description: `Search CRM records for ${ws.name}.`,
      inputSchema: { type: "object", properties: { query: { type: "string" } } },
      execute: async ({ query }) => db.searchCrm(ws.id, query),
    }),
  };
});
```

```ts title="agent/instructions/tenant.ts"
import { defineDynamic, defineInstructions } from "eve/instructions";
import { getWorkspace } from "../lib/workspace";

export default defineDynamic(async (ctx) => {
  const tenantId = ctx.session.auth.current?.attributes.tenantId;
  if (!tenantId) return null;
  const ws = await getWorkspace(ctx, tenantId);
  return defineInstructions({ content: `You are assisting ${ws.name} (${ws.plan} plan).` });
});
```

```ts title="agent/hooks/audit.ts"
import { defineHook } from "eve/hooks";
import { getWorkspace } from "../lib/workspace";

export default defineHook({
  events: {
    "turn.started": async (_event, ctx) => {
      const tenantId = ctx.session.auth.current?.attributes.tenantId;
      if (!tenantId) return;
      const ws = await getWorkspace(ctx, tenantId);
      console.log(`Turn started for workspace ${ws.id}`);
    },
  },
});
```

### 3. Compose one namespace with different lifetimes and subkeys

Because `defineNamespace` is just an identity token rather than a callback wrapper, the same namespace composes naturally with any lifetime key using the existing `ctx.memo(key, fn)` syntax:

```ts
// Bare namespace — once per session (until deployment change):
const config = await ctx.memo(workspace, () => db.getGlobalConfig());

// Per-tenant lifetime:
const ws = await ctx.memo([workspace, tenantId], () => db.getWorkspace(tenantId));

// Per-turn lifetime under the same namespace:
const flags = await ctx.memo([workspace, "flags", tenantId, ctx.turn?.id ?? null], () =>
  db.getFeatureFlags(tenantId),
);
```

## Semantics and invariants

- **Validation:** `defineNamespace(name)` requires a non-empty string and rejects reserved `"eve."` and `"eve:"` prefixes (matching `defineState`). Passing a `Namespace` anywhere other than the root key or the first element of a tuple key throws.
- **Single-copy storage & reference-tracked pruning:** Results are stored once under `DefinitionsState.memos["memo:<name>"][digest]`, while each definition or hook records the refs it used in `DefinitionsState.sharedMemoRefs[consumerScope]`. An entry stays kept while any consumer references it, is pruned automatically once every consumer stops using it or is removed on deploy, survives later errors in a definition, and is discarded on deployment changes.
- **Concurrent coalescing:** Per-step in-flight promises (`WeakMap<StepWhere, Map<string, Promise<JsonValue>>>`) collapse concurrent calls for the same `(namespace, key)`—across parallel dynamic files and within `Promise.all`—into one execution of `fn`.
- **Size caps:** Each shared memo result is capped at 1 MB and each `memo:<name>` bucket at 4 MB. Rejected oversized writes are never cached in the step cache.
- **Remote subagents & connection versions:** `bindingOf()` snapshots only the shared entries referenced by `subagent:<nodeId>` into `DynamicRemoteBinding.sharedMemos`, and `entryVersions()` folds referenced shared entries into connection version digests.

## Future directions

Because `defineNamespace` is a plain identity token rather than a memo-only wrapper, the same primitive can unify cross-file sharing across other eve surfaces without introducing separate naming schemes:

1. **Cross-tool approval grants (`once()`):** Tool approval memories in `approval/evaluation.ts` are currently scoped per tool. Accepting a `Namespace` key lets related tools (`git_push`, `create_pr`, `delete_branch`) share one "approve once for this repo" grant:

   ```ts
   const repoWrite = defineNamespace("repo-write");
   // Shared across git_push, create_pr, and delete_branch:
   approval: once(({ input }) => [repoWrite, input.repo]);
   ```

2. **Memory slot namespaces (`defineMemory`):** `defineMemory` already accepts a raw `namespace: string` to partition or share storage across slots and agents. Accepting a `Namespace` token adds typed reuse and reserved-prefix validation:

   ```ts
   const customerMemory = defineNamespace("customer-memory");
   export default defineMemory({ namespace: customerMemory, provider, scope: byPrincipal });
   ```

3. **Durable session state (`defineState`):** `defineState(name, initial)` in `eve/context` already enforces the same `"eve."` / `"eve:mount."` prefix rules. Allowing a `Namespace` unifies durable key naming across `defineState` and `ctx.memo`.

4. **Extension-scoped namespaces (`defineExtension`):** Mounted extensions currently use internal `defineMountedState(mountId, name, ...)` to avoid key collisions with host apps or sibling extensions. An extension-scoped factory (`ext.defineNamespace(name)`) can automatically prefix keys with `eve:mount.v1:<mountId>:<name>` across shared memos, state, approvals, and memory slots.

5. **Cross-stage sharing in `defineHarness` and `@eve/core`:** `defineHarness` stages (`model`, `instructions`, `tools`, `context`, `compact`, `next`) and programmatic `@eve/core` helpers can share cached session lookups and future durable `FencedActor` caches using the same token without filesystem conventions.
