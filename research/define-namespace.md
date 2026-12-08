---
issue: https://github.com/vercel/eve/pull/7474
status: in-progress
last_updated: "2026-12-08"
---

# `defineNamespace`: shared session namespaces across files and capabilities

## Problem

Plain `ctx.memo(key, fn)` keys are scoped to the mounted definition that calls them so independent files and extensions can safely use bare keys like `ctx.session.id`, `ctx.turn?.id`, or `tenantId` without colliding. When several dynamic files or hooks need the same lookup (such as a tenant or workspace database query), per-file isolation forces each file to execute the lookup independently and store its own copy of the JSON result in `DefinitionsState.memos`.

## Proposal

Introduce a minimal, reusable namespace token:

```ts
import { defineNamespace, type DynamicModelContext } from "eve";
import { db } from "./db";

export const workspace = defineNamespace("workspace");

export function getWorkspace(ctx: DynamicModelContext, tenantId: string) {
  return ctx.memo([workspace, tenantId], () => db.getWorkspace(tenantId));
}
```

### Authoring API and semantics

- `defineNamespace(name: string): Namespace` creates an opaque branded token (`Symbol.for("eve.namespace")`). Names must be non-empty strings and cannot start with `"eve."` or `"eve:"` (reserved for framework internals and mounted extensions, matching `defineState`).
- Passing a `Namespace` as the root key (`ctx.memo(ns, fn)`) or the first element of a tuple key (`ctx.memo([ns, ...rest], fn)`) opts out of per-file isolation while keeping the single `ctx.memo(key, fn)` calling convention. Passing a `Namespace` anywhere else in a key throws.
- **Single-copy storage & reference-tracked pruning:** Values are stored once under `DefinitionsState.memos["memo:<name>"][digest]`, and each dynamic definition or hook records the shared refs it used in `DefinitionsState.sharedMemoRefs[consumerScope]`. A shared entry stays kept while any consumer references it, is pruned once all consumers stop using it or are removed in a new deployment, survives later errors in a definition, and is discarded on deployment changes.
- **Concurrent coalescing:** Per-step in-flight promises (`WeakMap<StepWhere, Map<string, Promise<JsonValue>>>`) collapse concurrent calls to the same `(namespace, key)`—both across parallel dynamic files (`Promise.allSettled`) and within a single file (`Promise.all`)—into one execution of `fn`.
- **Remote subagents & connection versions:** `bindingOf()` snapshots only the shared entries referenced by `subagent:<nodeId>` into `DynamicRemoteBinding.sharedMemos`, and `entryVersions()` folds referenced shared entries into connection version digests.

## Future directions

Because `defineNamespace` is a plain identity token rather than a memo-only wrapper, the same primitive can unify cross-file sharing across other eve surfaces without adding separate naming schemes:

1. **Cross-tool approval grants (`once()`):** Tool approval memories in `approval/evaluation.ts` are currently scoped per tool. Accepting a `Namespace` key (e.g. `once([repoWrite, repo])`) lets related tools (`git_push`, `create_pr`, `delete_branch`) share a single "approve once for this repo" grant safely.
2. **Memory slot namespaces (`defineMemory`):** `defineMemory` already accepts a `namespace: string` to partition or share storage across slots and agents. Accepting a `Namespace` token provides typed reuse and reserved-prefix validation.
3. **Durable session state (`defineState`):** `defineState(name, initial)` in `eve/context` uses the same `"eve."` / `"eve:mount."` prefix rules. Allowing a `Namespace` unifies durable key naming across `defineState` and `ctx.memo`.
4. **Extension-scoped namespaces (`defineExtension`):** Mounted extensions currently rely on internal `defineMountedState(mountId, name, ...)` to avoid key collisions with host apps or other extensions. Exposing a mount-scoped namespace factory (`ext.defineNamespace(name)`) can automatically prefix keys with `eve:mount.v1:<mountId>:<name>` across shared memos, state, approvals, and memory slots.
5. **Cross-stage sharing in `defineHarness` and `@eve/core`:** `defineHarness` stages (`model`, `instructions`, `tools`, `context`, `compact`, `next`) and programmatic `@eve/core` helpers can share cached session lookups and future durable `FencedActor` caches using the same token without filesystem conventions.
