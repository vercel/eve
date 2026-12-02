---
title: "Author an Extension"
description: "Create, configure, build, and publish a reusable eve extension package."
---

Authoring guide for creating reusable packages described in [Extensions](/docs/extensions).

## Author: create an extension

### Create the package

Start with the extension scaffold:

```bash
npx eve@latest extension init my-crm
```

The command creates the package with `extension/extension.ts`, TypeScript configuration, and build and publish metadata. It also installs dependencies and initializes Git. Files under `extension/` follow the same layout as an agent:

```
@acme/crm/
  package.json
  extension/
    extension.ts
    tools/search.ts
    channels/webhook.ts
    connections/api.ts
    skills/triage/SKILL.md
    schedules/sync.ts
    subagents/reviewer/agent.ts
    instructions.md
    hooks/audit.ts
    lib/http.ts
```

Each directory accepts the same static and dynamic forms as in an agent. For example, `extension/instructions.ts` works like `extension/instructions.md`, and `extension/connections/` can contain `defineDynamic(...)`. Keep shared code in `extension/lib/`.

Names come from paths, so call the tool `search`, not `crm_search`. The agent's mount adds a prefix such as `crm__`; see [Mount it](/docs/extensions#mount-it).

The extension root can't declare agent configuration, instrumentation,
[memory](/docs/memory), a sandbox, or nested extensions, because the agent that
mounts the extension decides those. A subagent under `extension/subagents/` has
its own agent configuration, memory, and sandbox like any other
[declared subagent](/docs/subagents).

### Add configuration and contributions

`extension/extension.ts` default-exports a `defineExtension` handle. Give it a [Standard Schema](https://standardschema.dev) when the agent that mounts it provides settings:

```ts title="extension/extension.ts"
import { defineExtension } from "eve/extension";
import { z } from "zod";

export default defineExtension({
  config: z.object({
    apiKey: z.string(),
    baseUrl: z.string().url().default("https://api.acme.example"),
  }),
});
```

Any file in the extension, including a schedule handler, can import that handle to read the validated configuration, with defaults applied:

```ts title="extension/tools/search.ts"
import { defineTool } from "eve/tools";
import { z } from "zod";

import extension from "../extension";

export default defineTool({
  description: "Search the CRM.",
  inputSchema: z.object({ query: z.string() }),
  async execute({ query }) {
    const { apiKey, baseUrl } = extension.config;
    return { query, baseUrl, authenticated: apiKey.length > 0 };
  },
});
```

If no configuration is needed, export `defineExtension()` and let agents re-export it directly. Config schemas must validate synchronously.

`defineState` keys belong to the mount path and state name, so two mounts of the same package don't share state; see [Mount it](/docs/extensions#mount-it).

Tools under `extension/tools/` and `extension/subagents/<id>/tools/` can also use [`defineWorkflowTool`](/docs/tools/workflows) (`execute`, `task`, and `serve`) with `"use workflow"`, and helpers under `extension/lib/` can use `"use step"`. Workflow IDs, step IDs, and `extension.config` stay isolated per mount. Because `"use workflow"` bodies replay inside a sandbox without `process.env` or Node.js APIs, read `extension.config` inside `"use step"` helpers whenever mounts configure values from `process.env` or Node.js APIs.

### Add a subagent

Author a subagent under `extension/subagents/<id>/` with the same files as an agent's [declared subagent](/docs/subagents). Mounting the extension as `crm` exposes `extension/subagents/reviewer/` as `crm__reviewer`. The subagent's own tools, connections, skills, hooks, instructions, sandbox, and nested subagents stay inside it and keep their path-derived names. The subagent uses the extension's mount path for its state keys, but keeps its own state.

Files inside the subagent can import the extension handle. A tool under `extension/subagents/reviewer/tools/` reads the configuration from the agent's `agent/extensions/crm.ts` mount. The subagent can also mount another extension under `extension/subagents/<id>/extensions/`, with configuration taken from its own extension's configuration:

```ts
// extension/subagents/reviewer/extensions/search.ts
import search from "@acme/search";

import crm from "../../../extension.js";

export default search({ apiKey: crm.config.searchApiKey });
```

### Build and optionally publish

The scaffold's `package.json` declares separate source and distribution roots:

```jsonc title="package.json"
{
  "name": "my-crm",
  "version": "0.0.0",
  "type": "module",
  "eve": {
    "extension": {
      "source": "./extension",
      "dist": "./dist/extension",
      "externalDependencies": ["@acme/runtime-sdk"],
    },
  },
  "files": ["dist"],
  "exports": {
    ".": {
      "types": "./dist/index.d.ts",
      "default": "./dist/index.mjs",
    },
    "./tools": {
      "types": "./dist/tools/index.d.ts",
      "default": "./dist/tools/index.mjs",
    },
  },
  "scripts": {
    "build": "eve extension build",
    "prepare": "eve extension build",
    "typecheck": "tsc",
  },
  "dependencies": {
    "@acme/runtime-sdk": "^x",
    "zod": "^x",
  },
  "devDependencies": {
    "@types/node": "^x",
    "eve": "x.y.z",
    "typescript": "^x",
  },
  "peerDependencies": {
    "eve": "*",
  },
  "engines": {
    "node": ">=24",
  },
}
```

The scaffold omits `engines` when it creates a workspace package.

Build the package with `eve extension build`:

```bash
eve extension build
```

`eve extension build` writes an agent-shaped `dist/extension` tree with skill assets, type declarations, and the eve version that built it. It also manages the package exports for the mount factory (`@acme/crm`) and tool definitions (`@acme/crm/tools`). Publish `dist/`; agents don't need the TypeScript source.

| Package entry                        | What to put there                                                                                                                       |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| `devDependencies.eve`                | An exact version, which pins the authoring API and build tools                                                                          |
| `peerDependencies.eve`               | `*`, so the agent provides eve at runtime. eve checks the build's recorded version, not this range.                                     |
| `dependencies`                       | Runtime packages such as `zod` or an SDK. Most are bundled into the agent. Don't add eve here.                                          |
| `eve.extension.externalDependencies` | Packages that must keep a normal Node.js package layout at runtime, such as a native addon or an SDK that loads package-relative assets |

Each package in `externalDependencies` must also appear in `dependencies`, `optionalDependencies`, or `peerDependencies`. The agent keeps it external with its complete package tree. The agent author doesn't edit `agent.ts` or install the package directly.

A workspace-only extension uses the same package contract without publishing; see [Use an extension in a workspace](/docs/extensions#use-an-extension-in-a-workspace).
