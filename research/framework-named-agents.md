---
issue: https://github.com/vercel/eve/issues/4210
status: proposed
last_updated: "2026-12-04"
---

# Named agents in eve/nuxt and eve/sveltekit

## Problem and dependencies

[Nuxt](../docs/guides/frontend/nuxt.mdx) and [SvelteKit](../docs/guides/frontend/sveltekit.mdx)
now discover `agents/` workspaces and mount members by name through the shared
framework integration introduced in [#6097](https://github.com/vercel/eve/pull/6097).
That supersedes the workspace work in [#3690](https://github.com/vercel/eve/pull/3690),
which closed without merging. The remaining gap is configuring agents outside a single
workspace: unlike [`eve/next`](../docs/guides/frontend/nextjs.mdx#use-multiple-agents),
neither integration accepts an explicit `agents` map or `servicePrefix` overrides.
The browser's `agent: "support"` option only selects an already mounted route.

On non-Vercel hosts, SvelteKit forwards production requests through the opt-in
`createEveHandle()` hook that [#5327](https://github.com/vercel/eve/pull/5327)
added for [#4211](https://github.com/vercel/eve/issues/4211). Its `agents` map
sets production upstreams, so align the plugin's map with the hook's shape and
routing semantics. The hook is needed only for self-hosting, not for SvelteKit
development, preview, or Vercel parity.

## Proposed authoring API

```ts
// nuxt.config.ts
export default defineNuxtConfig({
  modules: ["eve/nuxt"],
  eve: {
    agents: {
      billing: "../agents/billing",
      support: {
        root: "../agents/support",
        buildCommand: "pnpm build:eve",
        servicePrefix: "/_eve_internal/support",
      },
    },
  },
});
```

```ts
// vite.config.ts
import { sveltekit } from "@sveltejs/kit/vite";
import { eveSvelteKit } from "eve/sveltekit";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [eveSvelteKit({ agents: { billing: "../agents/billing" } }), sveltekit()],
});
```

- Explicit maps mount agents at `/eve/<name>/v1/*`. Resolve roots relative to
  the host app root unless absolute. Reject empty maps, invalid public names,
  and combining `agents` with `eveRoot`, as Next does.
- Without `agents`, keep automatic workspace discovery at `eveRoot ?? hostRoot`
  and the unnamed fallback at `/eve/v1/*`. Use entry order for explicit maps
  and existing member order for workspaces when assigning local production ports.
- For generated Vercel services, per-agent `buildCommand` overrides
  `eveBuildCommand`, which overrides the generated command.
- For production forwarding to a configured origin, allow an integration-wide
  private `servicePrefix` and per-agent overrides. Append `/<name>` to the
  integration-wide prefix for named agents without an override. Normalize
  prefixes as Next does and reject root-only or duplicate private prefixes.
  Without a configured prefix, preserve the public path on the origin, as
  Nuxt does today. Do not introduce Next's private default for existing mounts.

## Routing by environment

| Environment                          | Requests to `/eve/<name>/v1/<path>`                                                                                                                                  |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Development and SvelteKit preview    | Forward to the selected agent's `/eve/v1/<path>`, as for workspace members today.                                                                                    |
| Generated Vercel output              | Route to the selected service before filesystem handling and keep the existing `request.path` transform to `/eve/v1/<path>`.                                         |
| Self-hosted on local ports           | Forward to `/eve/v1/<path>` on the selected loopback port. Nuxt already offsets ports for workspace members; SvelteKit needs the production hook.                    |
| Self-hosted with a configured origin | Preserve `/eve/<name>/v1/<path>` by default. With `servicePrefix`, forward to `<origin><servicePrefix>/eve/v1/<path>`; the upstream proxy strips the private prefix. |

Nuxt's production destination remains fixed at build time. SvelteKit's
hook resolves it at runtime and should compose with the app's `handle` using
SvelteKit's `sequence`. The operator starts non-Vercel agent processes and
forwards workflow callbacks as well as transport routes. For path-based mounts,
set `EVE_PUBLIC_ROUTE_PREFIX=/eve/<name>` in the agent's build and runtime
environments; this preserves generated URLs but does not replace request
rewrites. See [Add a peer frontend](../docs/guides/deployment/self-hosted-operations.md#add-a-peer-frontend)
and [Set the public callback origin](../docs/guides/deployment/self-hosting/index.md#set-the-public-callback-origin).

## Shared implementation boundary

Extend the existing resolver and service builder in
`packages/eve/src/shared/framework-eve-integration.ts`. Nuxt owns its route
rules; SvelteKit uses `shared/vite-eve-plugin.ts` for development, preview,
and Vercel output. Both already use the shared dev-server manager and
`assembleEveVercelServices`; keep workspace member selection, service naming,
and public route prefixes on those paths. Validate collisions before writing
Vercel output. Hand-maintained `vercel.json` services still need a matching eve
service for every resolved agent; the operator owns routing in that config.

Do not change Next, `eve/vite`, TanStack, the browser bindings, or the eve
protocol as part of this proposal.

## Validation for implementation

- Test explicit-map validation, option precedence, private-prefix collisions,
  and local port ordering. Preserve the default and workspace routes.
- Exercise named routing through Nuxt and SvelteKit development and generated
  Vercel services. Verify that hand-maintained services still control routing.
- Exercise Nuxt self-hosted origin and port modes. Verify that SvelteKit hook
  forwarding composes with the app's own hook.
- Document the explicit options without removing workspace instructions.
  The implementation needs its own public API review and changeset.
