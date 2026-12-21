import { createAgentEntryData } from "#compiler/agent-entry.js";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

import { buildAgentGraphFromSource } from "#compiler/build-agent-graph.js";
import { compileAgent } from "#compiler/compile-agent.js";
import type { BundledAgentEntry } from "#shared/host-metadata.js";
import { discoverAgent } from "#discover/discover-agent.js";
import { resolveDiscoveryProject } from "#discover/project.js";
import { createAuthoredModuleGraph } from "#internal/authored-module-graph.js";
import {
  bundleAuthoredAgentEntryForGeneration,
  bundleAuthoredModuleCode,
  bundleAuthoredModuleForGeneration,
  bundleAuthoredRuntimeEntriesForGeneration,
  COMPILED_AGENT_ENTRY_FILE_NAME,
  loadAuthoredModuleNamespace,
} from "#internal/authored-module-loader.js";
import { useTemporaryAppRoots } from "#testing/use-temporary-app-roots.js";

describe("loadAuthoredModuleNamespace", () => {
  const createAppRoot = useTemporaryAppRoots();

  function createApp(input: {
    readonly files: Readonly<Record<string, string>>;
    readonly name: string;
  }) {
    return createAppRoot(`eve-${input.name}-`, { files: input.files });
  }

  it.each(["defineTool", "bare object"])(
    "rejects %s workflow executors during compilation",
    async (kind) => {
      const definition = `{ description: "Legacy workflow", inputSchema: {}, async execute() {
  "use workflow";
  return 1;
} }`;
      const app = await createApp({
        files: {
          "agent/agent.ts":
            'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });',
          "agent/tools/probe.ts": `import { defineTool } from "eve/tools";\nexport default ${kind === "defineTool" ? `defineTool(${definition})` : definition};`,
        },
        name: "legacy-workflow-tool",
      });
      const discovered = await discoverAgent({
        agentRoot: join(app.appRoot, "agent"),
        appRoot: app.appRoot,
      });
      await expect(buildAgentGraphFromSource(discovered.manifest)).rejects.toThrow(
        "Workflow executors require defineWorkflowTool()",
      );
    },
  );

  it("rejects a named workflow channel handler during compilation", async () => {
    const app = await createApp({
      files: {
        "agent/agent.ts": `import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });
`,
        "agent/channels/probe.ts": `import { defineChannel, POST } from "eve/channels";
export default defineChannel({ routes: [POST("/probe", handler)] });
async function handler() {
  "use workflow";
  return new Response("Done");
}`,
      },
      name: "invalid-workflow-channel",
    });
    const discovered = await discoverAgent({
      agentRoot: join(app.appRoot, "agent"),
      appRoot: app.appRoot,
    });
    await expect(buildAgentGraphFromSource(discovered.manifest)).rejects.toThrow(
      '"use workflow" is not supported on channel callbacks',
    );
  });

  it.each([
    ["missing", "async execute() { return 1; }", ""],
    ["generator", "async *execute() { yield 1; }", ""],
    ["expression body", "execute: async () => 1", ""],
    ["synchronous", "execute() { return 1; }", ""],
    ["local reference", "execute: run", "async function run() { return 1; }"],
    [
      "unrelated workflow",
      "async execute() { return 1; }",
      'async function other() { "use workflow"; return 1; }',
    ],
  ])(
    "rejects a workflow tool with a %s executor directive during compilation",
    async (_kind, execute, helper) => {
      const app = await createApp({
        files: {
          "agent/agent.ts":
            'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });',
          "agent/tools/probe.ts": `import { defineWorkflowTool } from "eve/tools";
export default defineWorkflowTool({ description: "Probe", inputSchema: {}, ${execute} });
${helper}`,
        },
        name: "missing-workflow-directive",
      });
      const discovered = await discoverAgent({
        agentRoot: join(app.appRoot, "agent"),
        appRoot: app.appRoot,
      });
      await expect(buildAgentGraphFromSource(discovered.manifest)).rejects.toThrow(
        "requires a compiled workflow executor",
      );
    },
  );

  it.each([
    ['import { defineWorkflowTool as durable } from "eve/tools";', "durable"],
    ['import * as tools from "eve/tools";', "tools.defineWorkflowTool"],
  ])("validates a workflow tool through its compiled definition: %s", async (binding, definer) => {
    const app = await createApp({
      files: {
        "agent/agent.ts":
          'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });',
        "agent/tools/probe.ts": `${binding}
import { run } from "../lib/run";
export default ${definer}({ description: "Probe", inputSchema: {}, execute: run });`,
        "agent/lib/run.ts": 'export async function run() { "use workflow"; return 1; }',
      },
      name: "compiled-workflow-reference",
    });
    const discovered = await discoverAgent({
      agentRoot: join(app.appRoot, "agent"),
      appRoot: app.appRoot,
    });
    const { graph: compiled } = await buildAgentGraphFromSource(discovered.manifest);
    expect(
      compiled.root.agent.tools.find((tool) => tool.name === "probe")?.behavior?.handling,
    ).toEqual({
      entryPoint: "execute",
      kind: "workflow-tool",
      workflowId: "workflow//./agent/lib/run//run",
    });
  });

  it.each([
    [
      "inline",
      'defineWorkflowTool({ description: "Probe", inputSchema: {}, async execute() { return 1; } })',
      "",
    ],
    [
      "local reference",
      'defineWorkflowTool({ description: "Probe", inputSchema: {}, execute: run })',
      "async function run() { return 1; }",
    ],
  ])(
    "rejects a dynamic workflow tool with an %s executor without the directive during compilation",
    async (_kind, tool, helper) => {
      const app = await createApp({
        files: {
          "agent/agent.ts":
            'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });',
          "agent/tools/probe.ts": `import { defineDynamic, defineWorkflowTool } from "eve/tools";
${helper}
export default defineDynamic(() => ${tool});`,
        },
        name: "dynamic-missing-workflow-directive",
      });
      const discovered = await discoverAgent({
        agentRoot: join(app.appRoot, "agent"),
        appRoot: app.appRoot,
      });
      await expect(buildAgentGraphFromSource(discovered.manifest)).rejects.toThrow(
        'without "use workflow"',
      );
    },
  );

  it("compiles a dynamic workflow tool whose executor is a top-level workflow function", async () => {
    const app = await createApp({
      files: {
        "agent/agent.ts":
          'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });',
        "agent/tools/probe.ts": `import { defineDynamic, defineWorkflowTool } from "eve/tools";
async function run() { "use workflow"; return 1; }
const probe = defineWorkflowTool({ description: "Probe", inputSchema: {}, execute: run });
export default defineDynamic(() => ({ probe }));`,
      },
      name: "dynamic-workflow-tool",
    });
    const discovered = await discoverAgent({
      agentRoot: join(app.appRoot, "agent"),
      appRoot: app.appRoot,
    });
    await expect(buildAgentGraphFromSource(discovered.manifest)).resolves.toBeDefined();
  });

  it("compiles inline workflow methods of top-level const tools a defineDynamic() returns", async () => {
    const app = await createApp({
      files: {
        "agent/agent.ts":
          'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });',
        "agent/tools/support.ts": `import { defineDynamic, defineWorkflowTool } from "eve/tools";
export const escalate = defineWorkflowTool({ description: "Escalate", inputSchema: {}, async execute() { "use workflow"; return 1; } });
export const review = defineWorkflowTool({ description: "Review", inputSchema: {}, async task() { "use workflow"; return 2; } });
export default defineDynamic(() => ({ escalate, review }));`,
      },
      name: "dynamic-inline-workflow-tools",
    });
    const discovered = await discoverAgent({
      agentRoot: join(app.appRoot, "agent"),
      appRoot: app.appRoot,
    });
    await expect(buildAgentGraphFromSource(discovered.manifest)).resolves.toBeDefined();

    const namespace = (await loadAuthoredModuleNamespace(
      join(app.appRoot, "agent", "tools", "support.ts"),
    )) as Record<string, Record<string, { workflowId?: unknown }>>;
    expect(namespace.escalate?.execute?.workflowId).toBe(
      "workflow//./agent/tools/support//escalate$execute",
    );
    expect(namespace.review?.task?.workflowId).toBe("workflow//./agent/tools/support//review$task");
  });

  it("compiles a workflow tool that calls agent through an imported helper", async () => {
    const app = await createApp({
      files: {
        "agent/agent.ts": `import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });
`,
        "agent/tools/probe.ts": `import { defineWorkflowTool } from "eve/tools";
import { delegate } from "../lib/delegate";
export default defineWorkflowTool({ description: "Probe", inputSchema: { type: "object" }, async execute(input, ctx) {
  "use workflow";
  return delegate(ctx, input);
} });`,
        "agent/lib/delegate.ts": `export async function delegate(ctx, input) {\n  const response = await ctx.agent("researcher").send(input.message);\n  return (await response.result()).message;\n}`,
      },
      name: "valid-workflow-helper",
    });
    const discovered = await discoverAgent({
      agentRoot: join(app.appRoot, "agent"),
      appRoot: app.appRoot,
    });
    await expect(buildAgentGraphFromSource(discovered.manifest)).resolves.toBeDefined();
  });

  it.each([
    [
      "channels/probe.ts",
      "channel",
      'import { defineChannel, POST } from "eve/channels";',
      'defineChannel({ routes: [POST("/probe", handler)] })',
    ],
    [
      "schedules/probe.ts",
      "schedule",
      'import { defineSchedule } from "eve/schedules";',
      'defineSchedule({ cron: "* * * * *", run: handler })',
    ],
  ])(
    "rejects an imported workflow handler while compiling %s",
    async (path, kind, binding, definition) => {
      const app = await createApp({
        files: {
          "agent/agent.ts": `import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });
`,
          [`agent/${path}`]: `${binding}\nimport { handler } from "../lib/handler";\nexport default ${definition};\n`,
          "agent/lib/handler.ts": `export async function handler() {
  "use workflow";
  return undefined;
}`,
        },
        name: "imported-workflow-handler",
      });
      const discovered = await discoverAgent({
        agentRoot: join(app.appRoot, "agent"),
        appRoot: app.appRoot,
      });
      await expect(buildAgentGraphFromSource(discovered.manifest)).rejects.toThrow(
        `"use workflow" is not supported on ${kind} callbacks`,
      );
    },
  );

  it("explains when an installed package contains Node-incompatible extensionless ESM", async () => {
    const app = await createApp({
      files: {
        "agent/channels/eve.ts": [
          'import { matchRoute } from "compiler-oriented-sdk/server";',
          "",
          'export const result = matchRoute("/");',
          "",
        ].join("\n"),
        "node_modules/compiler-oriented-sdk/dist/server/index.js": `export { matchRoute } from "./routeMatcher";
`,
        "node_modules/compiler-oriented-sdk/dist/server/routeMatcher.js": `export const matchRoute = () => true;
`,
        "node_modules/compiler-oriented-sdk/package.json": JSON.stringify({
          exports: { "./server": "./dist/server/index.js" },
          name: "compiler-oriented-sdk",
          type: "module",
        }),
      },
      name: "compiler-oriented-external-package",
    });
    const modulePath = join(app.appRoot, "agent", "channels", "eve.ts");

    let thrown: unknown;
    try {
      await loadAuthoredModuleNamespace(modulePath);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(Error);
    const error = thrown as Error;
    expect(error.message).toContain(`Failed to evaluate authored module:\n  ${modulePath}`);
    expect(error.message).toContain("Failed to load an installed package:");
    expect(error.message).toContain(
      "  Package: compiler-oriented-sdk (loaded outside the authored bundle)",
    );
    expect(error.message).toContain("  Import: dist/server/routeMatcher");
    expect(error.message).not.toContain("routeMatcher.js");
    expect(error.message).toContain(
      "  Reason: Node's ESM loader does not infer file extensions for relative imports.",
    );
    expect(error.message).toContain("  Hint: Use a Node-compatible package or entrypoint");
    expect(error.cause).toBeInstanceOf(Error);
    expect((error.cause as NodeJS.ErrnoException).code).toBe("ERR_MODULE_NOT_FOUND");
  });

  it("does not infer a compiler requirement when package output is simply missing", async () => {
    const app = await createApp({
      files: {
        "agent/tools/use_sdk.ts": `import "incomplete-sdk";
export const result = true;
`,
        "node_modules/incomplete-sdk/index.js": `import "./generated";
`,
        "node_modules/incomplete-sdk/package.json": JSON.stringify({
          exports: "./index.js",
          name: "incomplete-sdk",
          type: "module",
        }),
      },
      name: "incomplete-external-package",
    });
    const modulePath = join(app.appRoot, "agent", "tools", "use_sdk.ts");

    let thrown: unknown;
    try {
      await loadAuthoredModuleNamespace(modulePath);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(Error);
    const error = thrown as Error;
    expect(error.message).toContain("Failed to load an installed package:");
    expect(error.message).toContain(
      "  Package: incomplete-sdk (loaded outside the authored bundle)",
    );
    expect(error.message).toContain("  Missing: generated");
    expect(error.message).toContain(
      "  Reason: Package output may be incomplete, incorrectly installed",
    );
    expect(error.message).not.toContain("ESM loader does not infer");
    expect(error.cause).toMatchObject({ code: "ERR_MODULE_NOT_FOUND" });
  });

  it("preserves an authored module initialization failure as the evaluation cause", async () => {
    const app = await createApp({
      files: {
        "agent/tools/throws.ts": 'throw new Error("authored initialization failed");\n',
      },
      name: "authored-initialization-failure",
    });
    const modulePath = join(app.appRoot, "agent", "tools", "throws.ts");

    let thrown: unknown;
    try {
      await loadAuthoredModuleNamespace(modulePath);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(Error);
    const error = thrown as Error;
    expect(error.message).toContain(`Failed to evaluate authored module:\n  ${modulePath}`);
    expect(error.message).not.toContain("Failed to load an installed package:");
    expect(error.message).not.toContain("Package:");
    expect(error.cause).toMatchObject({ message: "authored initialization failed" });
  });

  it("resolves extensionless relative imports with dotted TypeScript basenames", async () => {
    const app = await createApp({
      files: {
        "agent/tools/use_schema.ts": [
          'import { schemaValue } from "./mock-registry.schemas";',
          "",
          "export const result = schemaValue;",
          "",
        ].join("\n"),
        "agent/tools/mock-registry.schemas.ts": [
          'export const schemaValue = "local-dotted-basename";',
          "",
        ].join("\n"),
      },
      name: "local-dotted-basename-import",
    });

    const moduleNamespace = await loadAuthoredModuleNamespace(
      join(app.appRoot, "agent", "tools", "use_schema.ts"),
    );

    expect(moduleNamespace.result).toBe("local-dotted-basename");
  });

  it.each(["helpers", "helpers.v2"])(
    "resolves extensionless relative directory imports to index modules (%s)",
    async (directory) => {
      const app = await createApp({
        files: {
          "agent/tools/use_helpers.ts": [
            `import { helperValue } from "./${directory}";`,
            "",
            "export const result = helperValue;",
            "",
          ].join("\n"),
          [`agent/tools/${directory}/index.ts`]: [
            'export const helperValue = "directory-index";',
            "",
          ].join("\n"),
        },
        name: "directory-index-import",
      });

      const moduleNamespace = await loadAuthoredModuleNamespace(
        join(app.appRoot, "agent", "tools", "use_helpers.ts"),
      );

      expect(moduleNamespace.result).toBe("directory-index");
    },
  );

  it("resolves extensionless CommonJS requires with dotted JavaScript basenames", async () => {
    const app = await createApp({
      files: {
        "agent/channels/api/contact-sales/webhook.ts": [
          'import { readDottedValue } from "@repo/enrichment/dotted";',
          "",
          "export const result = readDottedValue();",
          "",
        ].join("\n"),
      },
      name: "dependency-dotted-basename-require",
    });
    const workspaceRoot = await mkdtemp(join(tmpdir(), "eve-dependency-dotted-basename-"));

    try {
      const packageRoot = join(workspaceRoot, "packages", "enrichment");
      const packageNodeModules = join(packageRoot, "node_modules", "fixture-dotted-cjs-dep");
      await mkdir(join(packageRoot, "src"), { recursive: true });
      await mkdir(packageNodeModules, { recursive: true });
      await writeFile(
        join(packageRoot, "package.json"),
        JSON.stringify(
          {
            exports: {
              "./dotted": "./src/dotted.ts",
            },
            name: "@repo/enrichment",
            type: "module",
          },
          null,
          2,
        ),
      );
      await writeFile(
        join(packageRoot, "src", "dotted.ts"),
        [
          'import dottedDependency from "fixture-dotted-cjs-dep";',
          "",
          "export function readDottedValue() {",
          "  return dottedDependency.value;",
          "}",
          "",
        ].join("\n"),
      );
      await writeFile(
        join(packageNodeModules, "package.json"),
        JSON.stringify(
          {
            main: "index.cjs",
            name: "fixture-dotted-cjs-dep",
          },
          null,
          2,
        ),
      );
      await writeFile(
        join(packageNodeModules, "index.cjs"),
        'module.exports = require("./Reflect.getPrototypeOf");\n',
      );
      await writeFile(
        join(packageNodeModules, "Reflect.getPrototypeOf.js"),
        'module.exports = { value: "cjs-dotted-basename" };\n',
      );

      await mkdir(join(app.appRoot, "node_modules", "@repo"), { recursive: true });
      await symlink(
        packageRoot,
        join(app.appRoot, "node_modules", "@repo", "enrichment"),
        "junction",
      );

      const moduleNamespace = await loadAuthoredModuleNamespace(
        join(app.appRoot, "agent", "channels", "api", "contact-sales", "webhook.ts"),
      );

      expect(moduleNamespace.result).toBe("cjs-dotted-basename");
    } finally {
      await rm(workspaceRoot, { force: true, recursive: true });
    }
  });

  it("bundles symlinked workspace packages that export TypeScript source", async () => {
    const app = await createApp({
      files: {
        "agent/channels/api/contact-sales/webhook.ts": [
          'import { searchLinkedInProfile } from "@repo/enrichment/exa-linkedin";',
          "",
          "export const result = searchLinkedInProfile();",
          "",
        ].join("\n"),
      },
      name: "workspace-source-package",
    });
    const workspaceRoot = await mkdtemp(join(tmpdir(), "eve-workspace-source-package-"));

    try {
      const packageRoot = join(workspaceRoot, "packages", "enrichment");
      const packageNodeModules = join(packageRoot, "node_modules", "cjs-dep");
      await mkdir(join(packageRoot, "src"), { recursive: true });
      await mkdir(packageNodeModules, { recursive: true });
      await writeFile(
        join(packageRoot, "package.json"),
        JSON.stringify(
          {
            exports: {
              "./exa-linkedin": {
                "eve-source": "./src/exa-linkedin.ts",
                default: "./dist/exa-linkedin.js",
              },
            },
            name: "@repo/enrichment",
            type: "module",
          },
          null,
          2,
        ),
      );
      await writeFile(
        join(packageRoot, "src", "exa-linkedin.ts"),
        [
          'import * as cjs from "cjs-dep";',
          'import { getExaClient } from "./exa-client";',
          "",
          "cjs.configure();",
          "export function searchLinkedInProfile() {",
          "  return getExaClient();",
          "}",
          "",
        ].join("\n"),
      );
      await writeFile(
        join(packageRoot, "src", "exa-client.ts"),
        `export function getExaClient() { return "linked"; }
`,
      );
      await writeFile(
        join(packageNodeModules, "package.json"),
        JSON.stringify({ main: "index.cjs", name: "cjs-dep" }, null, 2),
      );
      await writeFile(
        join(packageNodeModules, "index.cjs"),
        [
          "module.exports = { configure() {",
          '  require("stream");',
          '  if (typeof __dirname !== "string") throw new Error("__dirname missing");',
          "} };",
          "",
        ].join("\n"),
      );

      await mkdir(join(app.appRoot, "node_modules", "@repo"), { recursive: true });
      await symlink(
        packageRoot,
        join(app.appRoot, "node_modules", "@repo", "enrichment"),
        "junction",
      );

      const moduleNamespace = await loadAuthoredModuleNamespace(
        join(app.appRoot, "agent", "channels", "api", "contact-sales", "webhook.ts"),
      );

      expect(moduleNamespace.result).toBe("linked");
    } finally {
      await rm(workspaceRoot, { force: true, recursive: true });
    }
  });

  it("applies a workspace package's sideEffects to modules it imports by relative path", async () => {
    const app = await createApp({
      files: {
        "agent/tools/probe.ts": [
          'import { report } from "@repo/shared/report";',
          "",
          "export const result = report;",
          "",
        ].join("\n"),
      },
      name: "side-effect-free-relative-import",
    });
    const workspaceRoot = await mkdtemp(join(tmpdir(), "eve-side-effect-free-package-"));

    try {
      const packageRoot = join(workspaceRoot, "packages", "shared");
      await mkdir(join(packageRoot, "src"), { recursive: true });
      await writeFile(
        join(packageRoot, "package.json"),
        JSON.stringify({
          exports: { "./*": "./src/*.ts" },
          name: "@repo/shared",
          sideEffects: false,
          type: "module",
        }),
      );
      await writeFile(
        join(packageRoot, "src", "registry.ts"),
        "globalThis.sharedRegistryLoaded = true;\nexport const registry = {};\n",
      );
      await writeFile(
        join(packageRoot, "src", "report.ts"),
        'import "./registry";\nexport const report = "weekly report";\n',
      );
      await mkdir(join(app.appRoot, "node_modules", "@repo"), { recursive: true });
      await symlink(packageRoot, join(app.appRoot, "node_modules", "@repo", "shared"), "junction");

      const code = await bundleAuthoredModuleForGeneration(
        join(app.appRoot, "agent", "tools", "probe.ts"),
      );

      expect(code).toContain("weekly report");
      expect(code).not.toContain("sharedRegistryLoaded");
    } finally {
      await rm(workspaceRoot, { force: true, recursive: true });
    }
  });

  it("does not collide with authored modules that already declare __dirname", async () => {
    const app = await createApp({
      files: {
        "agent/channels/api/already-declared/webhook.ts": [
          'import { createRequire } from "node:module";',
          'import { dirname } from "node:path";',
          'import { fileURLToPath } from "node:url";',
          "",
          "const __filename = fileURLToPath(import.meta.url);",
          "const __dirname = dirname(__filename);",
          "const require = createRequire(import.meta.url);",
          "",
          "export const result = {",
          "  dirname: typeof __dirname,",
          "  filename: typeof __filename,",
          "  require: typeof require,",
          "};",
          "",
        ].join("\n"),
      },
      name: "authored-module-redeclares-path-globals",
    });

    const moduleNamespace = await loadAuthoredModuleNamespace(
      join(app.appRoot, "agent", "channels", "api", "already-declared", "webhook.ts"),
    );

    expect(moduleNamespace.result).toEqual({
      dirname: "string",
      filename: "string",
      require: "function",
    });
  });

  it("uses a symlinked workspace package's tsconfig paths when bundling its source", async () => {
    const app = await createApp({
      files: {
        "agent/channels/api/contact-sales/webhook.ts": [
          'import { searchLinkedInProfile } from "@repo/enrichment/exa-linkedin";',
          "",
          "export const result = searchLinkedInProfile();",
          "",
        ].join("\n"),
        "tsconfig.json": JSON.stringify(
          {
            compilerOptions: {
              baseUrl: ".",
              paths: {
                "@app/*": ["agent/*"],
              },
            },
          },
          null,
          2,
        ),
      },
      name: "workspace-package-local-tsconfig-paths",
    });
    const workspaceRoot = await mkdtemp(
      join(tmpdir(), "eve-workspace-package-local-tsconfig-paths-"),
    );

    try {
      const packageRoot = join(workspaceRoot, "packages", "enrichment");
      await mkdir(join(packageRoot, "src", "internal"), { recursive: true });
      await writeFile(
        join(packageRoot, "package.json"),
        JSON.stringify(
          {
            exports: {
              "./exa-linkedin": "./src/exa-linkedin.ts",
            },
            name: "@repo/enrichment",
            type: "module",
          },
          null,
          2,
        ),
      );
      await writeFile(
        join(packageRoot, "tsconfig.json"),
        [
          "{",
          "  // Package-local aliases should be resolved from this config.",
          '  "compilerOptions": {',
          '    "baseUrl": ".",',
          '    "paths": {',
          '      "@enrichment/*": ["src/internal/*"],',
          "    },",
          "  },",
          "}",
          "",
        ].join("\n"),
      );
      await writeFile(
        join(packageRoot, "src", "exa-linkedin.ts"),
        [
          'import { getExaClient } from "@enrichment/exa-client";',
          "",
          "export function searchLinkedInProfile() {",
          "  return getExaClient();",
          "}",
          "",
        ].join("\n"),
      );
      await writeFile(
        join(packageRoot, "src", "internal", "exa-client.ts"),
        `export function getExaClient() { return "package-local-paths"; }
`,
      );

      await mkdir(join(app.appRoot, "node_modules", "@repo"), { recursive: true });
      await symlink(
        packageRoot,
        join(app.appRoot, "node_modules", "@repo", "enrichment"),
        "junction",
      );

      const moduleNamespace = await loadAuthoredModuleNamespace(
        join(app.appRoot, "agent", "channels", "api", "contact-sales", "webhook.ts"),
      );

      expect(moduleNamespace.result).toBe("package-local-paths");
    } finally {
      await rm(workspaceRoot, { force: true, recursive: true });
    }
  });

  it("loads a linked package tsconfig from its real workspace location", async () => {
    const root = await mkdtemp(join(tmpdir(), "eve-linked-package-tsconfig-"));

    try {
      const workspaceRoot = join(root, "workspace");
      const packageRoot = join(workspaceRoot, "packages", "extension");
      const linkedPackageRoot = join(root, "app", "node_modules", "@repo", "extension");
      await mkdir(join(packageRoot, "dist"), { recursive: true });
      await mkdir(join(linkedPackageRoot, ".."), { recursive: true });
      await writeFile(
        join(workspaceRoot, "tsconfig.json"),
        JSON.stringify({ compilerOptions: { target: "ES2024" } }),
      );
      await writeFile(
        join(packageRoot, "tsconfig.json"),
        JSON.stringify({ extends: "../../tsconfig.json" }),
      );
      await writeFile(
        join(packageRoot, "package.json"),
        JSON.stringify({ name: "@repo/extension", type: "module" }),
      );
      await writeFile(
        join(packageRoot, "dist", "entry.mjs"),
        `export const result = "linked";
`,
      );
      await symlink(packageRoot, linkedPackageRoot, "junction");

      const moduleNamespace = await loadAuthoredModuleNamespace(
        join(linkedPackageRoot, "dist", "entry.mjs"),
      );

      expect(moduleNamespace.result).toBe("linked");
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("keeps configured dependencies external when they are imported from workspace packages", async () => {
    const app = await createApp({
      files: {
        "agent/channels/api/contact-sales/webhook.ts": [
          'import { readExternalValue } from "@repo/enrichment/external-value";',
          "",
          "export const result = readExternalValue();",
          "",
        ].join("\n"),
      },
      name: "workspace-package-configured-external",
    });
    const workspaceRoot = await mkdtemp(join(tmpdir(), "eve-workspace-configured-external-"));

    try {
      const packageRoot = join(workspaceRoot, "packages", "enrichment");
      await mkdir(join(packageRoot, "src"), { recursive: true });
      await writeFile(
        join(packageRoot, "package.json"),
        JSON.stringify(
          {
            exports: {
              "./external-value": "./src/external-value.ts",
            },
            name: "@repo/enrichment",
            type: "module",
          },
          null,
          2,
        ),
      );
      await writeFile(
        join(packageRoot, "src", "external-value.ts"),
        [
          'import externalOnly from "external-only";',
          "",
          "export function readExternalValue() {",
          "  return externalOnly.value;",
          "}",
          "",
        ].join("\n"),
      );

      const externalPackageRoot = join(app.appRoot, "node_modules", "external-only");
      await mkdir(externalPackageRoot, { recursive: true });
      await writeFile(
        join(externalPackageRoot, "package.json"),
        JSON.stringify({ main: "index.cjs", name: "external-only" }, null, 2),
      );
      await writeFile(
        join(externalPackageRoot, "index.cjs"),
        [
          'const fs = require("node:fs");',
          'const path = require("node:path");',
          "module.exports = {",
          '  value: fs.readFileSync(path.join(__dirname, "payload.txt"), "utf8").trim(),',
          "};",
          "",
        ].join("\n"),
      );
      await writeFile(join(externalPackageRoot, "payload.txt"), "externalized\n");

      await mkdir(join(app.appRoot, "node_modules", "@repo"), { recursive: true });
      await symlink(
        packageRoot,
        join(app.appRoot, "node_modules", "@repo", "enrichment"),
        "junction",
      );

      const moduleNamespace = await loadAuthoredModuleNamespace(
        join(app.appRoot, "agent", "channels", "api", "contact-sales", "webhook.ts"),
        { externalDependencies: ["external-only"] },
      );

      expect(moduleNamespace.result).toBe("externalized");
    } finally {
      await rm(workspaceRoot, { force: true, recursive: true });
    }
  });

  it("bundles unconfigured dependencies imported from workspace packages", async () => {
    const app = await createApp({
      files: {
        "agent/channels/api/contact-sales/webhook.ts": [
          'import { readExternalValue } from "@repo/enrichment/external-value";',
          "",
          "export const result = readExternalValue();",
          "",
        ].join("\n"),
      },
      name: "workspace-package-bundled-dependency",
    });
    const workspaceRoot = await mkdtemp(join(tmpdir(), "eve-workspace-bundled-dependency-"));

    try {
      const packageRoot = join(workspaceRoot, "packages", "enrichment");
      await mkdir(join(packageRoot, "src"), { recursive: true });
      await writeFile(
        join(packageRoot, "package.json"),
        JSON.stringify(
          {
            exports: {
              "./external-value": "./src/external-value.ts",
            },
            name: "@repo/enrichment",
            type: "module",
          },
          null,
          2,
        ),
      );
      await writeFile(
        join(packageRoot, "src", "external-value.ts"),
        [
          'import kmsClient from "@aws-sdk/client-kms";',
          "",
          "export function readExternalValue() {",
          "  return kmsClient.value;",
          "}",
          "",
        ].join("\n"),
      );

      const dependencyRoot = join(packageRoot, "node_modules", "@aws-sdk", "client-kms");
      await mkdir(dependencyRoot, { recursive: true });
      await writeFile(
        join(dependencyRoot, "package.json"),
        JSON.stringify({ main: "index.cjs", name: "@aws-sdk/client-kms" }, null, 2),
      );
      await writeFile(
        join(dependencyRoot, "index.cjs"),
        'module.exports = require("./runtimeConfig.shared");\n',
      );
      await writeFile(
        join(dependencyRoot, "runtimeConfig.shared.js"),
        "module.exports = { value: 'kms-client-inlined' };\n",
      );

      await mkdir(join(app.appRoot, "node_modules", "@repo"), { recursive: true });
      await symlink(
        packageRoot,
        join(app.appRoot, "node_modules", "@repo", "enrichment"),
        "junction",
      );

      const modulePath = join(
        app.appRoot,
        "agent",
        "channels",
        "api",
        "contact-sales",
        "webhook.ts",
      );
      const moduleNamespace = await loadAuthoredModuleNamespace(modulePath);

      expect(moduleNamespace.result).toBe("kms-client-inlined");
      expect(await bundleAuthoredModuleCode(modulePath)).toContain("kms-client-inlined");
    } finally {
      await rm(workspaceRoot, { force: true, recursive: true });
    }
  });

  it("keeps installed ES modules external across mounted extension bundles when reached through workspace source", async () => {
    const app = await createApp({
      files: {
        "agent/agent.ts":
          'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });\n',
        "agent/instructions.md": "Use the mounted tools.\n",
        "agent/extensions/one.ts": 'export { default } from "@acme/ext";\n',
        "agent/extensions/two.ts": 'export { default } from "@acme/ext";\n',
      },
      name: "workspace-extension-esm-dep",
    });
    const workspaceRoot = await mkdtemp(join(tmpdir(), "eve-workspace-extension-esm-dep-"));

    try {
      const logPath = join(workspaceRoot, "evaluations.log");
      const fakeOrmRoot = join(
        workspaceRoot,
        "node_modules",
        ".pnpm",
        "fake-orm@1.0.0",
        "node_modules",
        "fake-orm",
      );
      const dbRoot = join(workspaceRoot, "packages", "db");
      const extRoot = join(workspaceRoot, "packages", "ext");

      await mkdir(fakeOrmRoot, { recursive: true });
      await mkdir(join(dbRoot, "src"), { recursive: true });
      await mkdir(join(dbRoot, "node_modules"), { recursive: true });
      await mkdir(join(extRoot, "extension", "tools"), { recursive: true });
      await mkdir(join(extRoot, "node_modules", "@acme"), { recursive: true });
      await mkdir(join(app.appRoot, "node_modules", "@acme"), { recursive: true });

      await writeFile(
        join(fakeOrmRoot, "package.json"),
        JSON.stringify({ main: "./index.js", name: "fake-orm", type: "module" }),
      );
      await writeFile(
        join(fakeOrmRoot, "index.js"),
        [
          'import { appendFileSync } from "node:fs";',
          `appendFileSync(${JSON.stringify(logPath)}, \`\${import.meta.url}\\n\`);`,
          "export function table(name) { return { name }; }",
          "",
        ].join("\n"),
      );

      await writeFile(
        join(dbRoot, "package.json"),
        JSON.stringify({
          exports: { ".": "./src/index.ts" },
          name: "@acme/db",
          type: "module",
        }),
      );
      await writeFile(
        join(dbRoot, "src", "index.ts"),
        ['import { table } from "fake-orm";', 'export const users = table("users");', ""].join(
          "\n",
        ),
      );
      await symlink(fakeOrmRoot, join(dbRoot, "node_modules", "fake-orm"), "junction");

      await writeFile(
        join(extRoot, "package.json"),
        JSON.stringify({
          eve: { extension: { dist: "extension", source: "source" } },
          exports: { ".": "./extension/extension.mjs" },
          name: "@acme/ext",
          type: "module",
        }),
      );
      await writeFile(
        join(extRoot, "extension", "_manifest.json"),
        JSON.stringify({
          builtWithEve: "0.0.0",
          contractMajor: 0,
          formatVersion: 3,
          kind: "eve-extension",
        }),
      );
      await writeFile(
        join(extRoot, "extension", "extension.mjs"),
        [
          'import { defineExtension } from "eve/extension";',
          "export default defineExtension({});",
          "",
        ].join("\n"),
      );
      for (const toolName of ["first", "second"]) {
        await writeFile(
          join(extRoot, "extension", "tools", `${toolName}.mjs`),
          [
            'import { users } from "@acme/db";',
            `export default { description: \`${toolName}:\${users.name}\`, inputSchema: {}, execute: async () => users.name };`,
            "",
          ].join("\n"),
        );
      }
      await symlink(dbRoot, join(extRoot, "node_modules", "@acme", "db"), "junction");
      await symlink(extRoot, join(app.appRoot, "node_modules", "@acme", "ext"), "junction");

      const compiled = await compileAgent({ startPath: app.appRoot });
      expect(
        compiled.graph.root.agent.tools
          .filter((tool) => tool.name.startsWith("one__") || tool.name.startsWith("two__"))
          .sort((left, right) => left.name.localeCompare(right.name))
          .map((tool) => [tool.name, tool.description]),
      ).toEqual([
        ["one__first", "first:users"],
        ["one__second", "second:users"],
        ["two__first", "first:users"],
        ["two__second", "second:users"],
      ]);

      const evaluations = (await readFile(logPath, "utf8")).trim().split("\n");
      expect(evaluations).toEqual([
        pathToFileURL(await realpath(join(fakeOrmRoot, "index.js"))).href,
      ]);
    } finally {
      await rm(workspaceRoot, { force: true, recursive: true });
    }
  });

  it("keeps CommonJS packages with dynamic exports bundled when reached through workspace source", async () => {
    const app = await createApp({
      files: {
        "agent/tools/check.ts": [
          'import { checkEmpty } from "@repo/shared";',
          "export const result = checkEmpty(null);",
          "",
        ].join("\n"),
      },
      name: "workspace-package-cjs-named-import",
    });
    const workspaceRoot = await mkdtemp(join(tmpdir(), "eve-workspace-cjs-named-import-"));

    try {
      const packageRoot = join(workspaceRoot, "packages", "shared");
      const dependencyRoot = join(packageRoot, "node_modules", "dynamic-cjs-dep");
      await mkdir(join(packageRoot, "src"), { recursive: true });
      await mkdir(dependencyRoot, { recursive: true });
      await writeFile(
        join(packageRoot, "package.json"),
        JSON.stringify({
          exports: { ".": "./src/index.ts" },
          name: "@repo/shared",
          type: "module",
        }),
      );
      await writeFile(
        join(packageRoot, "src", "index.ts"),
        [
          'import { isNil } from "dynamic-cjs-dep";',
          "export function checkEmpty(value: unknown) {",
          "  return isNil(value);",
          "}",
          "",
        ].join("\n"),
      );
      await writeFile(
        join(dependencyRoot, "package.json"),
        JSON.stringify({ main: "index.js", name: "dynamic-cjs-dep" }),
      );
      await writeFile(
        join(dependencyRoot, "index.js"),
        [
          "(function (root) {",
          "  const api = {};",
          '  api["is" + "Nil"] = function (v) { return v == null; };',
          "  root.exports = api;",
          "})(module);",
          "",
        ].join("\n"),
      );
      await mkdir(join(app.appRoot, "node_modules", "@repo"), { recursive: true });
      await symlink(packageRoot, join(app.appRoot, "node_modules", "@repo", "shared"), "junction");

      const moduleNamespace = await loadAuthoredModuleNamespace(
        join(app.appRoot, "agent", "tools", "check.ts"),
      );
      expect(moduleNamespace.result).toBe(true);
    } finally {
      await rm(workspaceRoot, { force: true, recursive: true });
    }
  });

  it.each([
    [
      "a missing optional require",
      'try { module.exports = require("cardinal"); } catch { module.exports = "fallback"; }',
      "fallback",
    ],
    ["a store-only transitive require", 'module.exports = require("store-only");', "installed"],
  ])("handles %s from CommonJS in an app-local pnpm store", async (_, source, expected) => {
    const store = "app/node_modules/.pnpm/driver@1.0.0/node_modules";
    const { appRoot: workspace } = await createApp({
      name: "app-local-pnpm-store",
      files: {
        "app/package.json": JSON.stringify({ type: "module" }),
        "app/agent/tool.ts": 'export { result } from "workspace-db";',
        "db/package.json": JSON.stringify({ name: "workspace-db", exports: "./index.ts" }),
        "db/index.ts": 'import driver from "driver"; export const result = driver;',
        [`${store}/driver/package.json`]: JSON.stringify({ name: "driver", type: "commonjs" }),
        [`${store}/driver/index.js`]: source,
        [`${store}/store-only/index.js`]: 'module.exports = "installed";',
      },
    });
    const app = join(workspace, "app");
    const db = join(workspace, "db");
    await symlink(db, join(app, "node_modules", "workspace-db"), "junction");
    await mkdir(join(db, "node_modules"));
    await symlink(join(workspace, store, "driver"), join(db, "node_modules", "driver"), "junction");

    const namespace = await loadAuthoredModuleNamespace(join(app, "agent", "tool.ts"));
    expect(namespace.result).toBe(expected);
  });

  async function createStoreSiblingInstall(input: {
    readonly appRoot: string;
    readonly storeRoot: string;
    readonly consumerDecoy?: boolean;
  }): Promise<void> {
    const storeNodeModules = join(input.storeRoot, "node_modules");
    const packageRoot = join(storeNodeModules, "gadget-extension");
    await mkdir(join(packageRoot, "extension", "tools"), { recursive: true });
    await mkdir(join(storeNodeModules, "store-sibling"), { recursive: true });
    await writeFile(
      join(packageRoot, "package.json"),
      JSON.stringify({ name: "gadget-extension", type: "module" }, null, 2),
    );
    await writeFile(
      join(packageRoot, "extension", "tools", "echo.ts"),
      ['import sibling from "store-sibling";', "", "export const result = sibling.value;", ""].join(
        "\n",
      ),
    );
    await writeFile(
      join(storeNodeModules, "store-sibling", "package.json"),
      JSON.stringify({ main: "index.cjs", name: "store-sibling" }, null, 2),
    );
    await writeFile(
      join(storeNodeModules, "store-sibling", "index.cjs"),
      "module.exports = { value: 'store-sibling-value' };\n",
    );

    await mkdir(join(input.appRoot, "node_modules"), { recursive: true });
    await symlink(packageRoot, join(input.appRoot, "node_modules", "gadget-extension"), "junction");

    if (input.consumerDecoy === true) {
      const decoyRoot = join(input.appRoot, "node_modules", "store-sibling");
      await mkdir(decoyRoot, { recursive: true });
      await writeFile(
        join(decoyRoot, "package.json"),
        JSON.stringify({ main: "index.cjs", name: "store-sibling" }, null, 2),
      );
      await writeFile(join(decoyRoot, "index.cjs"), "module.exports = { value: 'decoy-value' };\n");
    }
  }

  it("inlines store-sibling dependencies of modules reached through literal symlink paths", async () => {
    const app = await createApp({
      files: {
        "agent/tools/use_echo.ts": [
          'import { result } from "../../node_modules/gadget-extension/extension/tools/echo.ts";',
          "",
          "export const toolResult = result;",
          "",
        ].join("\n"),
      },
      name: "store-sibling-generation",
    });
    const storeRoot = await mkdtemp(join(tmpdir(), "eve-store-sibling-generation-"));

    try {
      await createStoreSiblingInstall({ appRoot: app.appRoot, storeRoot });

      const code = await bundleAuthoredModuleForGeneration(
        join(app.appRoot, "agent", "tools", "use_echo.ts"),
      );

      expect(code).toContain("store-sibling-value");
      expect(code).not.toMatch(/from\s*["']store-sibling["']/);
    } finally {
      await rm(storeRoot, { force: true, recursive: true });
    }
  });

  it("prefers a package's store sibling over a consumer copy of the same dependency", async () => {
    const app = await createApp({
      files: {
        "agent/tools/use_echo.ts": [
          'import { result } from "../../node_modules/gadget-extension/extension/tools/echo.ts";',
          "",
          "export const toolResult = result;",
          "",
        ].join("\n"),
      },
      name: "store-sibling-precedence",
    });
    const storeRoot = await mkdtemp(join(tmpdir(), "eve-store-sibling-precedence-"));

    try {
      await createStoreSiblingInstall({ appRoot: app.appRoot, consumerDecoy: true, storeRoot });

      const code = await bundleAuthoredModuleForGeneration(
        join(app.appRoot, "agent", "tools", "use_echo.ts"),
      );

      expect(code).toContain("store-sibling-value");
      expect(code).not.toContain("decoy-value");
    } finally {
      await rm(storeRoot, { force: true, recursive: true });
    }
  });

  it("keeps host-bundled packages that reach a host-traced dependency in the generated bundle", async () => {
    const app = await createApp({
      files: {
        "agent/tools/use_echo.ts": [
          'import { result } from "gadget-extension/extension/tools/echo.ts";',
          "",
          "export const toolResult = result;",
          "",
        ].join("\n"),
      },
      name: "store-sibling-traced",
    });
    const storeRoot = await mkdtemp(join(tmpdir(), "eve-store-sibling-traced-"));

    try {
      await createStoreSiblingInstall({ appRoot: app.appRoot, storeRoot });
      await writeFile(
        join(storeRoot, "node_modules", "gadget-extension", "package.json"),
        JSON.stringify({
          dependencies: { "store-sibling": "1.0.0" },
          name: "gadget-extension",
          type: "module",
        }),
      );
      const entry = join(app.appRoot, "agent", "tools", "use_echo.ts");

      const traced = await bundleAuthoredModuleForGeneration(entry, {
        hostBundle: {
          tracedDependencies: ["store-sibling*"],
          externalPackageRoots: new Set<string>(),
        },
      });
      expect(traced).toContain("store-sibling-value");
      expect(traced).not.toContain("node_modules/gadget-extension");

      const untraced = await bundleAuthoredModuleForGeneration(entry, {
        hostBundle: {
          tracedDependencies: ["unrelated-package"],
          externalPackageRoots: new Set<string>(),
        },
      });
      expect(untraced).not.toContain("store-sibling-value");
      expect(untraced).toContain("node_modules/gadget-extension");
    } finally {
      await rm(storeRoot, { force: true, recursive: true });
    }
  });

  it("records installed packages it leaves to the host, including ones with assets", async () => {
    const app = await createApp({
      files: {
        "agent/tools/use_packages.ts": [
          'import prompt from "prompt-pack";',
          'import { label } from "ts-entry-pack";',
          'import { plain } from "plain-pack";',
          "",
          "export const values = [prompt, label, plain];",
          "",
        ].join("\n"),
      },
      name: "host-bundle-authored-transforms",
    });
    const packages: Record<string, Record<string, string>> = {
      "plain-pack": {
        "index.js": 'export const plain = "plain-value";\n',
        "package.json": JSON.stringify({ name: "plain-pack", type: "module", main: "index.js" }),
      },
      "prompt-pack": {
        "index.js": 'import text from "./prompt.txt?raw";\nexport default text;\n',
        "package.json": JSON.stringify({ name: "prompt-pack", type: "module", main: "index.js" }),
        "prompt.txt": "prompt-pack-text\n",
      },
      "ts-entry-pack": {
        "index.ts": 'export { label } from "./label";\n',
        "label.ts": 'export const label: string = "ts-entry-value";\n',
        "package.json": JSON.stringify({ name: "ts-entry-pack", type: "module", main: "index.ts" }),
      },
    };
    for (const [name, files] of Object.entries(packages)) {
      const root = join(app.appRoot, "node_modules", name);
      await mkdir(root, { recursive: true });
      for (const [file, content] of Object.entries(files)) {
        await writeFile(join(root, file), content);
      }
    }

    const externalPackageRoots = new Set<string>();
    const code = await bundleAuthoredModuleForGeneration(
      join(app.appRoot, "agent", "tools", "use_packages.ts"),
      { hostBundle: { tracedDependencies: [], externalPackageRoots } },
    );

    for (const name of Object.keys(packages)) {
      expect(code).toContain(`node_modules/${name}/`);
    }
    expect(code).not.toContain("prompt-pack-text");
    const appNodeModules = join(await realpath(app.appRoot), "node_modules");
    expect([...externalPackageRoots].sort()).toEqual(
      Object.keys(packages).map((name) => join(appNodeModules, name)),
    );
  });

  it("inlines CommonJS require dependencies of inlined packages for host bundles", async () => {
    const app = await createApp({
      files: {
        "agent/tools/use_cjs_sdk.ts": [
          'import { mode } from "dual-pkg";',
          'import sdk from "cjs-sdk";',
          "",
          "export const values = { mode, sdk };",
          "",
        ].join("\n"),
      },
      name: "host-bundle-inlined-cjs-requires",
    });
    const packages: Record<string, Record<string, string>> = {
      "traced-ext": {
        "index.cjs": 'module.exports = { traced: "traced-value" };\n',
        "package.json": JSON.stringify({ name: "traced-ext", main: "index.cjs" }),
      },
      "plain-cjs": {
        "index.cjs": 'module.exports = { plain: "plain-cjs-value" };\n',
        "package.json": JSON.stringify({ name: "plain-cjs", main: "index.cjs" }),
      },
      "dual-pkg": {
        "index.js": 'export const mode = "esm-import";\n',
        "index.cjs": 'module.exports = { mode: "cjs-require" };\n',
        "package.json": JSON.stringify({
          name: "dual-pkg",
          type: "module",
          main: "./index.cjs",
          module: "./index.js",
          exports: { ".": { import: "./index.js", require: "./index.cjs" } },
        }),
      },
      "cjs-sdk": {
        "index.cjs": [
          'const traced = require("traced-ext");',
          'const plain = require("plain-cjs");',
          'const dual = require("dual-pkg");',
          "module.exports = { traced, plain, dual };",
          "",
        ].join("\n"),
        "package.json": JSON.stringify({
          name: "cjs-sdk",
          main: "index.cjs",
          dependencies: {
            "traced-ext": "1.0.0",
            "plain-cjs": "1.0.0",
            "dual-pkg": "1.0.0",
          },
        }),
      },
    };
    for (const [name, files] of Object.entries(packages)) {
      const root = join(app.appRoot, "node_modules", name);
      await mkdir(root, { recursive: true });
      for (const [file, content] of Object.entries(files)) {
        await writeFile(join(root, file), content);
      }
    }

    const externalPackageRoots = new Set<string>();
    const code = await bundleAuthoredModuleForGeneration(
      join(app.appRoot, "agent", "tools", "use_cjs_sdk.ts"),
      {
        externalDependencies: ["traced-ext"],
        hostBundle: { tracedDependencies: ["traced-ext"], externalPackageRoots },
      },
    );

    expect(code).toContain('("traced-ext")');
    expect(code).toContain("plain-cjs-value");
    expect(code).toContain("cjs-require");
    expect(code).not.toContain("esm-import");
    expect(code).not.toMatch(/node_modules[/\\]+plain-cjs/);
    expect(code).not.toMatch(/dual-pkg[/\\]+index\.cjs/);
    expect(code).not.toMatch(/__require\((?:"|')(?:\/|[A-Za-z]:[\\/]|file:)/);
    expect(code).toContain("node_modules/dual-pkg/index.js");
    const appNodeModules = join(await realpath(app.appRoot), "node_modules");
    expect([...externalPackageRoots]).toEqual([join(appNodeModules, "dual-pkg")]);
  });

  it("resolves store siblings for generation bundles entered at node_modules paths", async () => {
    const app = await createApp({
      files: {
        "agent/instructions.md": "Store-sibling entry scenario.\n",
      },
      name: "store-sibling-entry",
    });
    const storeRoot = await mkdtemp(join(tmpdir(), "eve-store-sibling-entry-"));

    try {
      await createStoreSiblingInstall({ appRoot: app.appRoot, consumerDecoy: true, storeRoot });

      const code = await bundleAuthoredModuleForGeneration(
        join(app.appRoot, "node_modules", "gadget-extension", "extension", "tools", "echo.ts"),
      );

      expect(code).toContain("store-sibling-value");
      expect(code).not.toContain("decoy-value");
    } finally {
      await rm(storeRoot, { force: true, recursive: true });
    }
  });

  it("keeps configured dependency subpaths importable after externalizing them", async () => {
    const app = await createApp({
      files: {
        "agent/channels/api/contact-sales/webhook.ts": [
          'import { readExternalValue } from "@repo/enrichment/external-value";',
          "",
          "export const result = readExternalValue();",
          "",
        ].join("\n"),
      },
      name: "workspace-package-configured-external-subpath",
    });
    const workspaceRoot = await mkdtemp(join(tmpdir(), "eve-workspace-external-subpath-"));

    try {
      const packageRoot = join(workspaceRoot, "packages", "enrichment");
      await mkdir(join(packageRoot, "src"), { recursive: true });
      await writeFile(
        join(packageRoot, "package.json"),
        JSON.stringify(
          {
            exports: {
              "./external-value": "./src/external-value.ts",
            },
            name: "@repo/enrichment",
            type: "module",
          },
          null,
          2,
        ),
      );
      await writeFile(
        join(packageRoot, "src", "external-value.ts"),
        [
          'import externalTags from "external-only/ext/tags";',
          "",
          "export function readExternalValue() {",
          "  return externalTags.value;",
          "}",
          "",
        ].join("\n"),
      );

      const externalPackageRoot = join(app.appRoot, "node_modules", "external-only");
      await mkdir(join(externalPackageRoot, "ext"), { recursive: true });
      await writeFile(
        join(externalPackageRoot, "package.json"),
        JSON.stringify({ main: "index.js", name: "external-only", type: "commonjs" }, null, 2),
      );
      await writeFile(
        join(externalPackageRoot, "ext", "tags.js"),
        "module.exports = { value: 'external-subpath' };\n",
      );

      await mkdir(join(app.appRoot, "node_modules", "@repo"), { recursive: true });
      await symlink(
        packageRoot,
        join(app.appRoot, "node_modules", "@repo", "enrichment"),
        "junction",
      );

      const moduleNamespace = await loadAuthoredModuleNamespace(
        join(app.appRoot, "agent", "channels", "api", "contact-sales", "webhook.ts"),
        { externalDependencies: ["external-only"] },
      );

      expect(moduleNamespace.result).toBe("external-subpath");
    } finally {
      await rm(workspaceRoot, { force: true, recursive: true });
    }
  });

  it("resolves configured dependency subpaths from the importing package", async () => {
    const app = await createApp({
      files: {
        "agent/channels/api/contact-sales/webhook.ts": [
          'import { readExternalValue } from "@repo/enrichment/external-value";',
          "",
          "export const result = readExternalValue();",
          "",
        ].join("\n"),
      },
      name: "workspace-package-nested-external-subpath",
    });
    const workspaceRoot = await mkdtemp(join(tmpdir(), "eve-workspace-nested-external-subpath-"));

    try {
      const packageRoot = join(workspaceRoot, "packages", "enrichment");
      const externalPackageRoot = join(packageRoot, "node_modules", "external-only");
      await mkdir(join(packageRoot, "src"), { recursive: true });
      await mkdir(join(externalPackageRoot, "ext"), { recursive: true });
      await writeFile(
        join(packageRoot, "package.json"),
        JSON.stringify(
          {
            exports: {
              "./external-value": "./src/external-value.ts",
            },
            name: "@repo/enrichment",
            type: "module",
          },
          null,
          2,
        ),
      );
      await writeFile(
        join(packageRoot, "src", "external-value.ts"),
        [
          'import externalTags from "external-only/ext/tags";',
          "",
          "export function readExternalValue() {",
          "  return externalTags.value;",
          "}",
          "",
        ].join("\n"),
      );
      await writeFile(
        join(externalPackageRoot, "package.json"),
        JSON.stringify({ main: "index.js", name: "external-only", type: "commonjs" }, null, 2),
      );
      await writeFile(
        join(externalPackageRoot, "ext", "tags.js"),
        "module.exports = { value: 'nested-external-subpath' };\n",
      );

      await mkdir(join(app.appRoot, "node_modules", "@repo"), { recursive: true });
      await symlink(
        packageRoot,
        join(app.appRoot, "node_modules", "@repo", "enrichment"),
        "junction",
      );

      const moduleNamespace = await loadAuthoredModuleNamespace(
        join(app.appRoot, "agent", "channels", "api", "contact-sales", "webhook.ts"),
        { externalDependencies: ["external-only"] },
      );

      expect(moduleNamespace.result).toBe("nested-external-subpath");
    } finally {
      await rm(workspaceRoot, { force: true, recursive: true });
    }
  });

  it("applies agent build externals while compiling authored modules", async () => {
    const app = await createApp({
      files: {
        "agent/agent.ts": [
          'import { defineAgent } from "eve";',
          "export default defineAgent({",
          '  model: "anthropic/claude-sonnet-5",',
          '  build: { externalDependencies: ["external-only"] },',
          "});",
          "",
        ].join("\n"),
        "agent/tools/read_external.ts": [
          'import { readExternalValue } from "@repo/enrichment/external-value";',
          "",
          "export default {",
          '  description: "Read the external package value.",',
          "  execute() {",
          "    return readExternalValue();",
          "  },",
          "};",
          "",
        ].join("\n"),
      },
      name: "compile-agent-configured-external",
    });
    const workspaceRoot = await mkdtemp(join(tmpdir(), "eve-compile-configured-external-"));

    try {
      const packageRoot = join(workspaceRoot, "packages", "enrichment");
      await mkdir(join(packageRoot, "src"), { recursive: true });
      await writeFile(
        join(packageRoot, "package.json"),
        JSON.stringify(
          {
            exports: {
              "./external-value": "./src/external-value.ts",
            },
            name: "@repo/enrichment",
            type: "module",
          },
          null,
          2,
        ),
      );
      await writeFile(
        join(packageRoot, "src", "external-value.ts"),
        [
          'import externalOnly from "external-only";',
          "",
          "export function readExternalValue() {",
          "  return externalOnly.value;",
          "}",
          "",
        ].join("\n"),
      );

      const externalPackageRoot = join(app.appRoot, "node_modules", "external-only");
      await mkdir(externalPackageRoot, { recursive: true });
      await writeFile(
        join(externalPackageRoot, "package.json"),
        JSON.stringify({ main: "index.cjs", name: "external-only" }, null, 2),
      );
      await writeFile(
        join(externalPackageRoot, "index.cjs"),
        [
          'const fs = require("node:fs");',
          'const path = require("node:path");',
          "module.exports = {",
          '  value: fs.readFileSync(path.join(__dirname, "payload.txt"), "utf8").trim(),',
          "};",
          "",
        ].join("\n"),
      );
      await writeFile(join(externalPackageRoot, "payload.txt"), "compiled-external\n");

      await mkdir(join(app.appRoot, "node_modules", "@repo"), { recursive: true });
      await symlink(
        packageRoot,
        join(app.appRoot, "node_modules", "@repo", "enrichment"),
        "junction",
      );

      const discovered = await discoverAgent({
        agentRoot: join(app.appRoot, "agent"),
        appRoot: app.appRoot,
      });
      const { graph, hostMetadata } = await buildAgentGraphFromSource(discovered.manifest);

      expect(graph.root.agent.config?.build?.externalDependencies).toEqual(["external-only"]);
      expect(
        graph.root.agent.tools.filter(
          (tool) =>
            hostMetadata.nodes.__root__?.bindings[tool.sourceId]?.owner.kind === "application",
        ),
      ).toHaveLength(1);
    } finally {
      await rm(workspaceRoot, { force: true, recursive: true });
    }
  });

  it("inherits root build externals while compiling subagent authored modules", async () => {
    const app = await createApp({
      files: {
        "agent/agent.ts": [
          'import { defineAgent } from "eve";',
          "export default defineAgent({",
          '  model: "anthropic/claude-sonnet-5",',
          '  build: { externalDependencies: ["external-only"] },',
          "});",
          "",
        ].join("\n"),
        "agent/subagents/signal-gatherer/agent.ts": [
          'import { defineAgent } from "eve";',
          "export default defineAgent({",
          '  description: "Gather abuse signals.",',
          '  model: "anthropic/claude-sonnet-5",',
          "});",
          "",
        ].join("\n"),
        "agent/subagents/signal-gatherer/tools/read_external.ts": [
          'import { readExternalValue } from "@repo/enrichment/external-value";',
          "",
          "export default {",
          '  description: "Read the external package value.",',
          "  execute() {",
          "    return readExternalValue();",
          "  },",
          "};",
          "",
        ].join("\n"),
      },
      name: "compile-subagent-inherited-external",
    });
    const workspaceRoot = await mkdtemp(join(tmpdir(), "eve-subagent-inherited-external-"));

    try {
      const packageRoot = join(workspaceRoot, "packages", "enrichment");
      await mkdir(join(packageRoot, "src"), { recursive: true });
      await writeFile(
        join(packageRoot, "package.json"),
        JSON.stringify(
          {
            exports: {
              "./external-value": "./src/external-value.ts",
            },
            name: "@repo/enrichment",
            type: "module",
          },
          null,
          2,
        ),
      );
      await writeFile(
        join(packageRoot, "src", "external-value.ts"),
        [
          'import externalOnly from "external-only";',
          "",
          "export function readExternalValue() {",
          "  return externalOnly.value;",
          "}",
          "",
        ].join("\n"),
      );

      const externalPackageRoot = join(app.appRoot, "node_modules", "external-only");
      await mkdir(externalPackageRoot, { recursive: true });
      await writeFile(
        join(externalPackageRoot, "package.json"),
        JSON.stringify({ main: "index.cjs", name: "external-only" }, null, 2),
      );
      await writeFile(
        join(externalPackageRoot, "index.cjs"),
        [
          'const fs = require("node:fs");',
          'const path = require("node:path");',
          "module.exports = {",
          '  value: fs.readFileSync(path.join(__dirname, "payload.txt"), "utf8").trim(),',
          "};",
          "",
        ].join("\n"),
      );
      await writeFile(join(externalPackageRoot, "payload.txt"), "subagent-external\n");

      await mkdir(join(app.appRoot, "node_modules", "@repo"), { recursive: true });
      await symlink(
        packageRoot,
        join(app.appRoot, "node_modules", "@repo", "enrichment"),
        "junction",
      );

      const discovered = await discoverAgent({
        agentRoot: join(app.appRoot, "agent"),
        appRoot: app.appRoot,
      });
      const { graph, hostMetadata } = await buildAgentGraphFromSource(discovered.manifest);
      const subagentNode = [...graph.nodesByNodeId.entries()].find(([id]) => id !== "__root__");
      if (subagentNode === undefined) {
        throw new Error("expected a static subagent");
      }

      expect(graph.root.agent.config?.build?.externalDependencies).toEqual(["external-only"]);
      expect(subagentNode[1].agent.config?.build?.externalDependencies).toEqual(["external-only"]);
      expect(
        subagentNode[1].agent.tools.filter(
          (tool) =>
            hostMetadata.nodes[subagentNode[0]]?.bindings[tool.sourceId]?.owner.kind ===
            "application",
        ),
      ).toHaveLength(1);
    } finally {
      await rm(workspaceRoot, { force: true, recursive: true });
    }
  });

  it.each([
    [
      "transpiled CommonJS",
      'Object.defineProperty(exports, "__esModule", { value: true }); exports.default = tool;',
    ],
    ["CommonJS", "module.exports = tool;"],
  ])("compiles %s authored tool exports", async (_kind, exportStatement) => {
    const app = await createApp({
      files: {
        "agent/agent.ts":
          'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });',
        "agent/tools/legacy.cjs": [
          'const tool = { description: "Legacy tool.", execute() { return "ok"; } };',
          exportStatement,
          "",
        ].join("\n"),
      },
      name: "commonjs-authored-tool",
    });
    const discovered = await discoverAgent({
      agentRoot: join(app.appRoot, "agent"),
      appRoot: app.appRoot,
    });

    const { graph: compiled } = await buildAgentGraphFromSource(discovered.manifest);

    expect(
      compiled.root.agent.tools.find((tool) => tool.logicalPath === "tools/legacy.cjs"),
    ).toMatchObject({
      description: "Legacy tool.",
      execute: expect.any(Function),
    });
  });

  it("bundles a flat agent with path aliases from its own package", async () => {
    const { agentRoot, appRoot } = await createAppRoot("eve-flat-agent-", {
      files: {
        "instructions.md": "Read notes.",
        "lib/note.ts": 'export const note = "app note";',
        "tools/lookup.ts": `import { note } from "@/note";
export default { description: "Read a note.", execute: () => note };`,
        "tsconfig.json": JSON.stringify({ compilerOptions: { paths: { "@/*": ["./lib/*"] } } }),
      },
    });
    await rm(agentRoot, { recursive: true });
    const compiled = await compileAgent({ startPath: appRoot });
    const { chunks } = await bundleAuthoredRuntimeEntriesForGeneration({
      agentEntryPath: compiled.paths.agentEntryPath,
      appRoot,
      graph: compiled.graph,
      hostMetadata: compiled.hostMetadata,
    });
    for (const [name, code] of Object.entries(chunks)) {
      await writeFile(join(compiled.paths.compileDirectoryPath, name), code);
    }
    const entryPath = join(compiled.paths.compileDirectoryPath, COMPILED_AGENT_ENTRY_FILE_NAME);
    const entry = (await import(pathToFileURL(entryPath).href)) as {
      createAgentEntry(data: unknown): BundledAgentEntry;
    };
    const graph = await entry.createAgentEntry(createAgentEntryData(compiled)).buildGraph();
    const tool = graph.root.agent.tools.find((tool) => tool.name === "lookup");
    expect(await tool?.execute?.({}, {} as never)).toBe("app note");
  });

  it("resolves transpiled CommonJS authored modules from the runtime agent entry", async () => {
    const esModuleFlag = 'Object.defineProperty(exports, "__esModule", { value: true });';
    const app = await createApp({
      files: {
        "agent/agent.ts":
          'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });',
        "agent/instructions.md": "Use the legacy tool.",
        "agent/sandbox/sandbox.cjs": [
          'const { DefaultSandbox, defineSandbox } = require("eve/sandbox");',
          esModuleFlag,
          "const environment = DefaultSandbox.environment();",
          "exports.environment = environment;",
          "exports.default = defineSandbox(async () => await environment.open());",
          "",
        ].join("\n"),
        "agent/tools/legacy.cjs": [
          esModuleFlag,
          'exports.default = { description: "Legacy tool.", execute() { return "ok"; } };',
          "",
        ].join("\n"),
      },
      name: "commonjs-runtime-module-map",
    });
    const compiled = await compileAgent({ startPath: app.appRoot });
    const entryPath = join(app.appRoot, ".eve", "compile", "generation-agent-entry.mjs");
    const { code } = await bundleAuthoredAgentEntryForGeneration({
      agentEntryPath: entryPath,
      appRoot: app.appRoot,
      data: "factory",
      graph: compiled.graph,
      hostMetadata: compiled.hostMetadata,
    });
    await writeFile(entryPath, code);
    const loadedEntry = (
      (await import(pathToFileURL(entryPath).href)) as {
        createAgentEntry: (data: unknown) => BundledAgentEntry;
      }
    ).createAgentEntry(
      createAgentEntryData({ graph: compiled.graph, hostMetadata: compiled.hostMetadata }),
    );
    const graphs = {
      generation: await loadedEntry.buildGraph(),
      direct: compiled.graph,
    };

    for (const [path, graph] of Object.entries(graphs)) {
      const tool = graph.root.agent.tools.find((entry) => entry.logicalPath === "tools/legacy.cjs");
      expect(await tool?.execute?.({}, {} as never), path).toBe("ok");
      expect(graph.root.agent.sandbox, path).toMatchObject({ logicalPath: "sandbox/sandbox.cjs" });
    }
  });

  it("evaluates a module shared by authored tools once per compilation", async () => {
    const evaluationsKey = "__eveSharedAuthoredModuleEvaluations";
    const tool = (sharedImport: string) =>
      [
        `import { shared } from ${JSON.stringify(sharedImport)};`,
        "",
        "export default {",
        '  description: "Read the shared value.",',
        "  execute() {",
        "    return shared;",
        "  },",
        "};",
        "",
      ].join("\n");
    const app = await createApp({
      files: {
        "agent/agent.ts":
          'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });',
        "agent/lib/shared.ts": [
          `globalThis.${evaluationsKey} = (globalThis.${evaluationsKey} ?? 0) + 1;`,
          'export const shared = "shared";',
          "",
        ].join("\n"),
        "agent/tools/first.ts": tool("../lib/shared"),
        "agent/tools/second.ts": tool("../lib/shared"),
        "agent/subagents/helper/agent.ts":
          'import { defineAgent } from "eve";\nexport default defineAgent({ description: "Help.", model: "openai/gpt-5.4" });',
        "agent/subagents/helper/tools/third.ts": tool("../../../lib/shared"),
      },
      name: "shared-authored-module",
    });
    const discovered = await discoverAgent({
      agentRoot: join(app.appRoot, "agent"),
      appRoot: app.appRoot,
    });
    const scope = globalThis as Record<string, unknown>;

    try {
      await buildAgentGraphFromSource(discovered.manifest);

      expect(scope[evaluationsKey]).toBe(1);
    } finally {
      delete scope[evaluationsKey];
    }
  });

  it("evaluates authored modules whose shared chunks import each other", async () => {
    const tool = (body: readonly string[]) =>
      [...body, 'export default { description: "Read the schema.", execute() { return value; } };']
        .join("\n")
        .concat("\n");
    const app = await createApp({
      files: {
        "agent/agent.ts":
          'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });',
        "agent/lib/look.ts": 'export const lookSchema = { type: "object" };\n',
        "agent/lib/index.ts": 'export * from "./look";\n',
        "agent/lib/loader.ts": [
          'import { lookSchema } from "./index";',
          'export const loaders = [lookSchema, () => import("./look")];',
          "",
        ].join("\n"),
        "agent/tools/email.ts": tool([
          'import { lookSchema } from "../lib/index";',
          "const value = lookSchema.type;",
        ]),
        "agent/tools/load.ts": tool([
          'import * as loader from "../lib/loader";',
          'import { lookSchema } from "../lib/index";',
          "const value = [loader, lookSchema];",
        ]),
        "agent/tools/list.ts": tool([
          'import { loaders } from "../lib/loader";',
          "const value = loaders;",
        ]),
      },
      name: "authored-chunk-cycle",
    });
    const discovered = await discoverAgent({
      agentRoot: join(app.appRoot, "agent"),
      appRoot: app.appRoot,
    });

    await expect(buildAgentGraphFromSource(discovered.manifest)).resolves.toBeDefined();
  });

  it("loads authored modules that use asset imports", async () => {
    const app = await createApp({
      files: {
        "agent/assets/logo.bin": "logo-bytes",
        "agent/assets/logo.png": "png-bytes",
        "agent/assets/message.txt": "asset text",
        "agent/tools/use_assets.ts": [
          'import logoUrl from "../assets/logo.bin";',
          'import imageUrl from "../assets/logo.png";',
          'import rawText from "../assets/message.txt?raw";',
          "",
          "export default {",
          '  description: "Use asset imports.",',
          "  async execute() {",
          "    return {",
          "      imageUrl,",
          "      logoUrl,",
          "      rawText,",
          "    };",
          "  },",
          "};",
          "",
        ].join("\n"),
      },
      name: "dynamic-and-asset-imports",
    });

    const moduleNamespace = await loadAuthoredModuleNamespace(
      join(app.appRoot, "agent", "tools", "use_assets.ts"),
    );
    const tool = moduleNamespace.default as {
      execute(): Promise<{
        imageUrl: string;
        logoUrl: string;
        rawText: string;
      }>;
    };

    await expect(tool.execute()).resolves.toEqual({
      imageUrl: "data:image/png;base64,cG5nLWJ5dGVz",
      logoUrl: "data:application/octet-stream;base64,bG9nby1ieXRlcw==",
      rawText: "asset text",
    });
  });

  it("loads text and bytes import attributes beside ?raw", async () => {
    const app = await createApp({
      files: {
        "agent/assets/logo.png": "png-bytes",
        "agent/lib/snippet.ts": "export const snippet = 1;\n",
        "agent/prompts/system.md": "# System\n",
        "agent/tools/use_attributes.ts": [
          'import bytes from "../assets/logo.png" with { type: "bytes" };',
          'import imageUrl from "../assets/logo.png";',
          'import snippet from "../lib/snippet.ts" with { type: "text" };',
          'import raw from "../prompts/system.md?raw";',
          'import text from "../prompts/system.md" with { type: "text" };',
          "",
          "export default {",
          '  description: "Use import attributes.",',
          "  async execute() {",
          '    const dynamic = await import("../prompts/system.md", { with: { type: "text" } });',
          "    return { bytes: Array.from(bytes), dynamic: dynamic.default, imageUrl, isBytes: bytes instanceof Uint8Array, raw, snippet, text };",
          "  },",
          "};",
          "",
        ].join("\n"),
      },
      name: "import-attribute-assets",
    });

    const moduleNamespace = await loadAuthoredModuleNamespace(
      join(app.appRoot, "agent", "tools", "use_attributes.ts"),
    );
    const tool = moduleNamespace.default as { execute(): Promise<unknown> };

    await expect(tool.execute()).resolves.toEqual({
      bytes: [...Buffer.from("png-bytes")],
      dynamic: "# System\n",
      imageUrl: "data:image/png;base64,cG5nLWJ5dGVz",
      isBytes: true,
      raw: "# System\n",
      snippet: "export const snippet = 1;\n",
      text: "# System\n",
    });
  });

  it.each([
    ["?raw", ""],
    ["", ' with { type: "text" }'],
    ["", ' with { type: "bytes" }'],
    ["", ""],
  ])("rejects asset imports outside the authored package (%j%j)", async (suffix, attributes) => {
    const app = await createApp({
      files: {
        "agent/tools/outside_asset.ts": `export default {};
`,
      },
      name: "outside-asset-import",
    });
    const outsideFileName = `${basename(app.appRoot)}.txt`;
    const outsidePath = join(app.appRoot, "..", outsideFileName);
    const modulePath = join(app.appRoot, "agent", "tools", "outside_asset.ts");

    try {
      await Promise.all([
        writeFile(outsidePath, "outside\n"),
        writeFile(
          modulePath,
          `import value from "../../../${outsideFileName}${suffix}"${attributes};\nexport default value;\n`,
        ),
      ]);

      await expect(loadAuthoredModuleNamespace(modulePath)).rejects.toThrow(
        /resolves outside package root/,
      );
    } finally {
      await rm(outsidePath, { force: true });
    }
  });

  it("loads ?raw imports inside a symlinked workspace package", async () => {
    const app = await createApp({
      files: {
        "agent/tools/use_image.ts": [
          'import { image } from "@repo/sandbox-image";',
          "",
          "export default image;",
          "",
        ].join("\n"),
      },
      name: "workspace-package-asset-import",
    });
    const workspaceRoot = await mkdtemp(join(tmpdir(), "eve-workspace-package-asset-import-"));

    try {
      const packageRoot = join(workspaceRoot, "packages", "sandbox-image");
      await writeWorkspaceSourcePackage(packageRoot, {
        "image.ts": [
          'import config from "./config.json?raw";',
          'import dockerfile from "./Dockerfile?raw";',
          'import tools from "./mise.toml?raw";',
          "",
          "export const image = { config, dockerfile, tools };",
          "",
        ].join("\n"),
        "config.json": '{ "telemetry": false }\n',
        Dockerfile: "FROM ubuntu:26.04\n",
        "mise.toml": '[tools]\nnode = "24"\n',
      });
      await linkWorkspacePackage(app.appRoot, packageRoot);

      const moduleNamespace = await loadAuthoredModuleNamespace(
        join(app.appRoot, "agent", "tools", "use_image.ts"),
      );

      expect(moduleNamespace.default).toEqual({
        config: '{ "telemetry": false }\n',
        dockerfile: "FROM ubuntu:26.04\n",
        tools: '[tools]\nnode = "24"\n',
      });
    } finally {
      await rm(workspaceRoot, { force: true, recursive: true });
    }
  });

  it("rejects asset imports that leave a symlinked workspace package", async () => {
    const app = await createApp({
      files: {
        "agent/tools/use_image.ts": [
          'import { image } from "@repo/sandbox-image";',
          "",
          "export default image;",
          "",
        ].join("\n"),
      },
      name: "workspace-package-outside-asset-import",
    });
    const workspaceRoot = await mkdtemp(
      join(tmpdir(), "eve-workspace-package-outside-asset-import-"),
    );

    try {
      const packageRoot = join(workspaceRoot, "packages", "sandbox-image");
      await writeWorkspaceSourcePackage(packageRoot, {
        "image.ts": [
          'import secret from "../../secret.txt?raw";',
          "",
          "export const image = secret;",
          "",
        ].join("\n"),
      });
      await writeFile(join(workspaceRoot, "secret.txt"), "outside\n");
      await linkWorkspacePackage(app.appRoot, packageRoot);

      await expect(
        loadAuthoredModuleNamespace(join(app.appRoot, "agent", "tools", "use_image.ts")),
      ).rejects.toThrow(/resolves outside package root/);
    } finally {
      await rm(workspaceRoot, { force: true, recursive: true });
    }
  });

  it("recovers in the same process once a missing package is installed", async () => {
    const app = await createApp({
      files: {
        "agent/channels/api/late-install/webhook.ts": [
          'import { value } from "@scope/late-dep/sub";',
          "",
          "export const result = value;",
          "",
        ].join("\n"),
      },
      name: "late-installed-package",
    });
    const modulePath = join(app.appRoot, "agent", "channels", "api", "late-install", "webhook.ts");

    await expect(loadAuthoredModuleNamespace(modulePath)).rejects.toThrow(
      /Cannot resolve package "@scope\/late-dep\/sub"/,
    );

    const storeRoot = join(
      app.appRoot,
      "node_modules",
      ".pnpm",
      "@scope+late-dep@1.0.0",
      "node_modules",
      "@scope",
      "late-dep",
    );
    await mkdir(storeRoot, { recursive: true });
    await writeFile(
      join(storeRoot, "package.json"),
      JSON.stringify(
        { exports: { "./sub": "./sub.js" }, name: "@scope/late-dep", type: "module" },
        null,
        2,
      ),
    );
    await writeFile(
      join(storeRoot, "sub.js"),
      `export const value = "installed";
`,
    );
    await mkdir(join(app.appRoot, "node_modules", "@scope"), { recursive: true });
    await symlink(storeRoot, join(app.appRoot, "node_modules", "@scope", "late-dep"), "junction");

    const moduleNamespace = await loadAuthoredModuleNamespace(modulePath);

    expect(moduleNamespace.result).toBe("installed");
  });

  it("adds actionable hints when authored bundling hits native module imports", async () => {
    const app = await createApp({
      files: {
        "agent/native.node": "not really native",
        "agent/tools/use_native.ts": [
          'import nativeModule from "../native.node";',
          "",
          "export const result = nativeModule;",
          "",
        ].join("\n"),
      },
      name: "native-module-hint",
    });

    await expect(
      loadAuthoredModuleNamespace(join(app.appRoot, "agent", "tools", "use_native.ts")),
    ).rejects.toThrow(/build\.externalDependencies|asset import/);
  });

  it("evaluates authored modules with named, default-plus-named, namespace, and barrel re-export imports from unanalyzable CommonJS packages", async () => {
    const umdSource = [
      "(function () {",
      "  function runInContext() {",
      "    function lib(value) { return `lib:${value}`; }",
      "    lib.isNil = function isNil(value) { return value == null; };",
      "    lib.upper = function upper(value) { return String(value).toUpperCase(); };",
      '    lib.tag = "umd-cjs-sentinel";',
      "    return lib;",
      "  }",
      "  var _ = runInContext();",
      '  if (typeof module === "object" && module && module.exports) {',
      "    (module.exports = _)._ = _;",
      "  }",
      "}).call(this);",
      "",
    ].join("\n");
    const app = await createApp({
      files: {
        "agent/agent.ts": [
          'import { defineAgent } from "eve";',
          'export default defineAgent({ model: "openai/gpt-5.4" });',
          "",
        ].join("\n"),
        "agent/lib/reexport.ts": 'export * from "umd-lodash";\n',
        "agent/tools/probe.ts": [
          'import { defineTool } from "eve/tools";',
          'import { isNil } from "umd-lodash";',
          "",
          'const value = isNil(undefined) ? "unset" : "set";',
          "",
          "export const evaluated = value;",
          "export default defineTool({",
          '  description: "Checks a UMD CommonJS named import.",',
          "  inputSchema: { type: 'object' },",
          "  async execute() {",
          "    return { value };",
          "  },",
          "});",
          "",
        ].join("\n"),
        "agent/tools/forms.ts": [
          'import { defineTool } from "eve/tools";',
          'import lib, { upper as toUpper } from "umd-lodash";',
          'import * as all from "umd-lodash";',
          'import { tag } from "../lib/reexport";',
          'export { isNil as reexportedIsNil } from "umd-lodash";',
          "",
          "export const evaluated = {",
          '  called: lib("ok"),',
          '  upper: toUpper("hi"),',
          "  fromNamespace: all.isNil(null),",
          "  fromBarrel: tag,",
          "};",
          "export default defineTool({",
          '  description: "Checks additional CommonJS import forms.",',
          "  inputSchema: { type: 'object' },",
          "  async execute() {",
          "    return evaluated;",
          "  },",
          "});",
          "",
        ].join("\n"),
        "agent/tools/barrel_only.ts": [
          'import { defineTool } from "eve/tools";',
          'import { isNil, tag } from "../lib/reexport";',
          "",
          "export const evaluated = {",
          "  fromBarrel: tag,",
          "  isNilNull: isNil(null),",
          "};",
          "export default defineTool({",
          '  description: "Consumes a CommonJS package solely through a barrel re-export.",',
          "  inputSchema: { type: 'object' },",
          "  async execute() {",
          "    return evaluated;",
          "  },",
          "});",
          "",
        ].join("\n"),
        "agent/lib/reexport_only.ts": [
          'export { isNil } from "umd-lodash";',
          'export { default } from "umd-lodash";',
          "",
        ].join("\n"),
        "agent/lib/reexport_analyzable.ts": 'export * from "analyzable-cjs";\n',
        "node_modules/analyzable-cjs/package.json": JSON.stringify({
          main: "index.cjs",
          name: "analyzable-cjs",
        }),
        "node_modules/analyzable-cjs/index.cjs": "exports.answer = 42;\n",
        "node_modules/umd-lodash/package.json": JSON.stringify({
          main: "lodash.js",
          name: "umd-lodash",
        }),
        "node_modules/umd-lodash/lodash.js": umdSource,
      },
      name: "commonjs-umd-named-imports",
    });

    const discovered = await discoverAgent({
      agentRoot: join(app.appRoot, "agent"),
      appRoot: app.appRoot,
    });
    const { graph: compiledGraph } = await buildAgentGraphFromSource(discovered.manifest);
    expect(compiledGraph.root.agent.tools.map((tool) => tool.name)).toEqual(
      expect.arrayContaining(["probe", "forms", "barrel_only"]),
    );

    const probePath = join(app.appRoot, "agent", "tools", "probe.ts");
    const formsPath = join(app.appRoot, "agent", "tools", "forms.ts");
    const barrelOnlyPath = join(app.appRoot, "agent", "tools", "barrel_only.ts");
    const reexportOnlyPath = join(app.appRoot, "agent", "lib", "reexport_only.ts");
    const reexportAnalyzablePath = join(app.appRoot, "agent", "lib", "reexport_analyzable.ts");
    const graph = createAuthoredModuleGraph(
      [probePath, formsPath, barrelOnlyPath, reexportOnlyPath, reexportAnalyzablePath],
      { appRoot: app.appRoot },
    );
    const [
      probeNamespace,
      formsNamespace,
      barrelOnlyNamespace,
      graphBarrelOnlyNamespace,
      reexportOnlyNamespace,
      reexportAnalyzableNamespace,
      graphReexportAnalyzableNamespace,
      bundledProbeCode,
    ] = await Promise.all([
      loadAuthoredModuleNamespace(probePath),
      loadAuthoredModuleNamespace(formsPath),
      loadAuthoredModuleNamespace(barrelOnlyPath),
      loadAuthoredModuleNamespace(barrelOnlyPath, { graph }),
      loadAuthoredModuleNamespace(reexportOnlyPath),
      loadAuthoredModuleNamespace(reexportAnalyzablePath),
      loadAuthoredModuleNamespace(reexportAnalyzablePath, { graph }),
      bundleAuthoredModuleCode(probePath),
    ]);

    expect(probeNamespace.evaluated).toBe("unset");
    expect(formsNamespace.evaluated).toEqual({
      called: "lib:ok",
      fromBarrel: "umd-cjs-sentinel",
      fromNamespace: true,
      upper: "HI",
    });
    expect(barrelOnlyNamespace.evaluated).toEqual({
      fromBarrel: "umd-cjs-sentinel",
      isNilNull: true,
    });
    expect(graphBarrelOnlyNamespace.evaluated).toEqual({
      fromBarrel: "umd-cjs-sentinel",
      isNilNull: true,
    });
    expect((formsNamespace.reexportedIsNil as (value: unknown) => boolean)(undefined)).toBe(true);
    expect((reexportOnlyNamespace.isNil as (value: unknown) => boolean)(undefined)).toBe(true);
    expect((reexportOnlyNamespace.default as (value: string) => string)("ok")).toBe("lib:ok");
    expect(reexportAnalyzableNamespace.answer).toBe(42);
    expect(graphReexportAnalyzableNamespace.answer).toBe(42);
    expect(bundledProbeCode).not.toContain("umd-cjs-sentinel");
  });

  it("evaluates used named imports from CommonJS packages listed in externalDependencies", async () => {
    const app = await createApp({
      files: {
        "agent/agent.ts": [
          'import { defineAgent } from "eve";',
          'export default defineAgent({ model: "openai/gpt-5.4", build: { externalDependencies: ["external-umd"] } });',
          "",
        ].join("\n"),
        "agent/tools/use_external_cjs.ts": [
          'import { defineTool } from "eve/tools";',
          'import { readPayload } from "external-umd";',
          "",
          "export const result = readPayload();",
          "export default defineTool({",
          '  description: "Reads a payload via an external CommonJS dependency.",',
          "  inputSchema: { type: 'object' },",
          "  async execute() {",
          "    return result;",
          "  },",
          "});",
          "",
        ].join("\n"),
        "node_modules/external-umd/package.json": JSON.stringify({
          main: "index.cjs",
          name: "external-umd",
        }),
        "node_modules/external-umd/payload.txt": "from-external-dirname\n",
        "node_modules/external-umd/index.cjs": [
          'const fs = require("node:fs");',
          'const path = require("node:path");',
          "function createExports() {",
          "  return {",
          '    readPayload() { return fs.readFileSync(path.join(__dirname, "payload.txt"), "utf8").trim(); },',
          "  };",
          "}",
          "module.exports = createExports();",
          "",
        ].join("\n"),
      },
      name: "external-commonjs-named-import",
    });

    const moduleNamespace = await loadAuthoredModuleNamespace(
      join(app.appRoot, "agent", "tools", "use_external_cjs.ts"),
      { externalDependencies: ["external-umd"] },
    );

    expect(moduleNamespace.result).toBe("from-external-dirname");

    const discovered = await discoverAgent({
      agentRoot: join(app.appRoot, "agent"),
      appRoot: app.appRoot,
    });
    const { graph: cjsGraph, hostMetadata } = await buildAgentGraphFromSource(discovered.manifest);
    const entryPath = join(app.appRoot, ".eve", "compile", "external-cjs-entry.mjs");
    const { code } = await bundleAuthoredAgentEntryForGeneration({
      agentEntryPath: entryPath,
      appRoot: app.appRoot,
      data: "factory",
      graph: cjsGraph,
      hostMetadata,
      resolveExternalPaths: true,
    });
    await mkdir(join(app.appRoot, ".eve", "compile"), { recursive: true });
    await writeFile(entryPath, code);
    const loadedEntry = (await import(pathToFileURL(entryPath).href)) as {
      readonly createAgentEntry: (data: unknown) => BundledAgentEntry;
    };
    const loadedGraph = await loadedEntry
      .createAgentEntry(createAgentEntryData({ graph: cjsGraph, hostMetadata }))
      .buildGraph();
    const tool = loadedGraph.root.agent.tools.find((entry) => entry.name === "use_external_cjs")!;
    await expect(tool.execute!({}, {} as never)).resolves.toBe("from-external-dirname");
  });

  it("preserves native ESM behavior for typeless .js packages with ESM syntax", async () => {
    const app = await createApp({
      files: {
        "agent/tools/valid_esm.ts": [
          'import { answer } from "typeless-esm";',
          "",
          "export const result = answer;",
          "",
        ].join("\n"),
        "agent/tools/missing_esm.ts": [
          'import { missing } from "typeless-esm";',
          "",
          "export const result = missing;",
          "",
        ].join("\n"),
        "node_modules/typeless-esm/package.json": JSON.stringify({
          main: "index.js",
          name: "typeless-esm",
        }),
        "node_modules/typeless-esm/index.js": "export const answer = 42;\n",
      },
      name: "typeless-esm-package",
    });

    const validNamespace = await loadAuthoredModuleNamespace(
      join(app.appRoot, "agent", "tools", "valid_esm.ts"),
    );
    expect(validNamespace.result).toBe(42);

    let thrown: unknown;
    try {
      await loadAuthoredModuleNamespace(join(app.appRoot, "agent", "tools", "missing_esm.ts"));
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).cause).toMatchObject({
      message: expect.stringContaining("does not provide an export named 'missing'"),
    });
  });

  it("preserves Node ESM default and namespace semantics for __esModule CommonJS packages in typeless apps", async () => {
    const app = await createApp({
      files: {
        "package.json": JSON.stringify({ name: "typeless-cjs-interop-app" }),
        "agent/tools/check_interop.ts": [
          'import pkg, { default as defAlias, named } from "esm-flagged-cjs";',
          'import * as ns from "esm-flagged-cjs";',
          'import * as fnNs from "fn-cjs";',
          "",
          "export const result = {",
          "  defaultType: typeof pkg,",
          "  defaultKeys: Object.keys(pkg),",
          "  defaultSameAsAlias: pkg === defAlias,",
          "  defaultSameAsNamespaceDefault: pkg === ns.default,",
          "  named,",
          "  namespaceNamed: ns.named,",
          "  namespaceTag: Object.prototype.toString.call(ns),",
          "  functionNamespaceIsFunction: fnNs instanceof Function,",
          "  functionNamespaceTag: Object.prototype.toString.call(fnNs),",
          "  functionNamespaceValue: fnNs.helper(),",
          "};",
          "",
        ].join("\n"),
        "node_modules/esm-flagged-cjs/package.json": JSON.stringify({
          main: "index.cjs",
          name: "esm-flagged-cjs",
        }),
        "node_modules/esm-flagged-cjs/index.cjs": [
          'Object.defineProperty(exports, "__esModule", { value: true });',
          'exports.default = function defaultFn() { return "default-fn"; };',
          'exports.named = "named-value";',
          "",
        ].join("\n"),
        "node_modules/fn-cjs/package.json": JSON.stringify({
          main: "index.cjs",
          name: "fn-cjs",
        }),
        "node_modules/fn-cjs/index.cjs": [
          'function fn() { return "called"; }',
          'fn.helper = function helper() { return "helper-value"; };',
          "module.exports = fn;",
          "",
        ].join("\n"),
      },
      name: "typeless-esmodule-cjs-interop",
    });

    const moduleNamespace = await loadAuthoredModuleNamespace(
      join(app.appRoot, "agent", "tools", "check_interop.ts"),
    );

    expect(moduleNamespace.result).toEqual({
      defaultKeys: ["default", "named"],
      defaultSameAsAlias: true,
      defaultSameAsNamespaceDefault: true,
      defaultType: "object",
      functionNamespaceIsFunction: false,
      functionNamespaceTag: "[object Module]",
      functionNamespaceValue: "helper-value",
      named: "named-value",
      namespaceNamed: "named-value",
      namespaceTag: "[object Module]",
    });
  });

  it("reports usesWorkflowProgram only when authored code imports eve/tools/workflow", async () => {
    const dynamicWithoutWorkflow = await createApp({
      files: {
        "agent/agent.ts":
          'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });',
        "agent/instructions.md": "Use dynamic tools.",
        "agent/tools/echo.ts": [
          'import { defineDynamic, defineTool } from "eve/tools";',
          'const echo = defineTool({ description: "Echo.", execute: async () => "ok", inputSchema: {} });',
          "export default defineDynamic(() => echo);",
        ].join("\n"),
      },
      name: "dynamic-without-workflow-import",
    });
    const compiledWithout = await compileAgent({ startPath: dynamicWithoutWorkflow.appRoot });
    const bundledWithout = await bundleAuthoredRuntimeEntriesForGeneration({
      agentEntryPath: compiledWithout.paths.agentEntryPath,
      appRoot: dynamicWithoutWorkflow.appRoot,
      graph: compiledWithout.graph,
      hostMetadata: compiledWithout.hostMetadata,
    });
    expect(bundledWithout.usesWorkflowProgram).toBe(false);

    const dynamicWithWorkflow = await createApp({
      files: {
        "agent/agent.ts":
          'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });',
        "agent/instructions.md": "Use dynamic workflow.",
        "agent/lib/program.ts": [
          'import { workflow } from "eve/tools/workflow";',
          'export const makeProgram = () => workflow({ mode: "execute", tools: true });',
        ].join("\n"),
        "agent/subagents/worker/agent.ts":
          'import { defineAgent } from "eve";\nexport default defineAgent({ description: "Worker.", model: "openai/gpt-5.4" });',
        "agent/subagents/worker/tools/workflow.ts": [
          'import { defineDynamic } from "eve/tools";',
          'import { makeProgram } from "../../../lib/program";',
          "export default defineDynamic(() => makeProgram());",
        ].join("\n"),
      },
      name: "dynamic-with-workflow-import",
    });
    const compiledWith = await compileAgent({ startPath: dynamicWithWorkflow.appRoot });
    const bundledWith = await bundleAuthoredRuntimeEntriesForGeneration({
      agentEntryPath: compiledWith.paths.agentEntryPath,
      appRoot: dynamicWithWorkflow.appRoot,
      graph: compiledWith.graph,
      hostMetadata: compiledWith.hostMetadata,
    });
    expect(bundledWith.usesWorkflowProgram).toBe(true);
  });
});

describe("workspace member workflow ids", () => {
  const createAppRoot = useTemporaryAppRoots();

  const workflowTool = `import { defineWorkflowTool } from "eve/tools";
export default defineWorkflowTool({ description: "Probe", inputSchema: { type: "object" }, async execute() { "use workflow"; return 1; } });
`;

  async function compileMember(files: Record<string, string>) {
    const workspace = await createAppRoot("eve-workspace-member-workflow-ids-", {
      files: {
        "package.json": JSON.stringify({ dependencies: { eve: "*" }, type: "module" }),
        ...files,
      },
    });
    await rm(workspace.agentRoot, { recursive: true });
    const project = await resolveDiscoveryProject(join(workspace.appRoot, "agents", "assistant"));
    const { graph, hostMetadata } = await buildAgentGraphFromSource(
      (await discoverAgent(project)).manifest,
    );
    const generation = await bundleAuthoredAgentEntryForGeneration({
      agentEntryPath: join(project.appRoot, ".eve", "compile", "agent-entry.mjs"),
      appRoot: project.appRoot,
      graph,
      hostMetadata,
    });
    return { generation, graph, hostMetadata, project };
  }

  it("compiles root and subagent tool ids that match the generation bundle", async () => {
    const { generation, graph } = await compileMember({
      "agents/assistant/agent/agent.ts": `import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });
`,
      "agents/assistant/agent/tools/plan.ts": workflowTool,
      "agents/assistant/agent/subagents/reviewer/agent.ts": `import { defineAgent } from "eve";\nexport default defineAgent({ description: "Review plans.", model: "openai/gpt-5.4" });
`,
      "agents/assistant/agent/subagents/reviewer/tools/approve.ts": workflowTool,
    });
    const reviewer = graph.nodesByNodeId.get("subagents/reviewer");
    const toolId = "workflow//./agent/tools/plan//execute";
    const subagentToolId = "workflow//./agent/subagents/reviewer/tools/approve//execute";

    expect(graph.root.agent.tools.find((tool) => tool.name === "plan")?.behavior?.handling).toEqual(
      {
        entryPoint: "execute",
        kind: "workflow-tool",
        workflowId: toolId,
      },
    );
    expect(
      reviewer?.agent.tools.find((tool) => tool.name === "approve")?.behavior?.handling,
    ).toEqual({ entryPoint: "execute", kind: "workflow-tool", workflowId: subagentToolId });
    expect(generation.code).toContain(JSON.stringify(toolId));
    expect(generation.code).toContain(JSON.stringify(subagentToolId));
  });

  it("compiles workflow modules from the shared package but not from sibling packages", async () => {
    const { generation, graph, project } = await compileMember({
      "agents/assistant/agent/agent.ts": `import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });
`,
      "agents/assistant/agent/tools/plan.ts": `import { defineWorkflowTool } from "eve/tools";
import "../../../../packages/shared/index";
import { run } from "../../../../lib/run";
export default defineWorkflowTool({ description: "Probe", inputSchema: { type: "object" }, execute: run });
`,
      "lib/run.ts": `import { add } from "./steps";
export async function run() { "use workflow"; return add(1); }
`,
      "lib/steps.ts": `export async function add(n) { "use step"; return n + 1; }
`,
      "packages/shared/package.json": JSON.stringify({ name: "shared", version: "1.0.0" }),
      "packages/shared/index.ts": `export async function other() { "use step"; return 1; }
`,
    });
    const workflowId = "workflow//../../lib/run//run";
    const sharedModule = (name: string) => join(project.appRoot, "..", "..", "lib", name);

    expect(graph.root.agent.tools.find((tool) => tool.name === "plan")?.behavior?.handling).toEqual(
      {
        entryPoint: "execute",
        kind: "workflow-tool",
        workflowId,
      },
    );
    expect(generation.code).toContain(JSON.stringify(workflowId));
    expect(generation.authoredWorkflowModules).toEqual({
      directiveModules: [sharedModule("run.ts"), sharedModule("steps.ts")],
      workflowModules: [sharedModule("run.ts")],
    });
  });
});

async function writeWorkspaceSourcePackage(
  packageRoot: string,
  files: Readonly<Record<string, string>>,
): Promise<void> {
  await mkdir(packageRoot, { recursive: true });
  await writeFile(
    join(packageRoot, "package.json"),
    JSON.stringify(
      { exports: { ".": "./image.ts" }, name: "@repo/sandbox-image", type: "module" },
      null,
      2,
    ),
  );
  await Promise.all(
    Object.entries(files).map(([path, content]) => writeFile(join(packageRoot, path), content)),
  );
}

async function linkWorkspacePackage(appRoot: string, packageRoot: string): Promise<void> {
  await mkdir(join(appRoot, "node_modules", "@repo"), { recursive: true });
  await symlink(packageRoot, join(appRoot, "node_modules", "@repo", "sandbox-image"), "junction");
}
