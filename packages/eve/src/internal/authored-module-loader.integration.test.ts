import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { buildStaticManifest } from "#compiler/build-manifest.js";
import { dynamicEvaluate } from "#dynamic/definition.js";
import { loadAuthoredModuleNamespace } from "#internal/authored-module-loader.js";
import { readWorkflowFunctionId } from "#shared/workflow-function-id.js";
import { useTemporaryAppRoots } from "#testing/use-temporary-app-roots.js";

describe("loadAuthoredModuleNamespace", () => {
  const createAppRoot = useTemporaryAppRoots();

  it.each([
    [
      "dotted TypeScript basename",
      "./mock-registry.schemas",
      "agent/tools/mock-registry.schemas.ts",
      "local-dotted-basename",
    ],
    ["directory index", "./helpers", "agent/tools/helpers/index.ts", "directory-index"],
    [
      "dotted directory index",
      "./helpers.v2",
      "agent/tools/helpers.v2/index.ts",
      "dotted-directory-index",
    ],
  ])(
    "resolves extensionless relative imports for %s",
    async (_label, specifier, targetFile, expected) => {
      const app = await createAppRoot("eve-loader-dotted-ts-", {
        files: {
          "agent/tools/entry.ts": `import { value } from ${JSON.stringify(specifier)};\nexport const result = value;\n`,
          [targetFile]: `export const value = ${JSON.stringify(expected)};\n`,
        },
      });

      const ns = await loadAuthoredModuleNamespace(join(app.appRoot, "agent", "tools", "entry.ts"));
      expect(ns.result).toBe(expected);
    },
  );

  it("resolves extensionless CommonJS requires with dotted JavaScript basenames", async () => {
    const app = await createAppRoot("eve-loader-dotted-cjs-", {
      files: {
        "agent/tools/entry.ts":
          'import { readDotted } from "@repo/enrichment/dotted";\nexport const result = readDotted();\n',
      },
    });
    const workspaceRoot = await mkdtemp(join(tmpdir(), "eve-loader-dotted-cjs-ws-"));

    try {
      const pkgRoot = join(workspaceRoot, "packages", "enrichment");
      const depRoot = join(pkgRoot, "node_modules", "dotted-cjs-dep");
      await mkdir(join(pkgRoot, "src"), { recursive: true });
      await mkdir(depRoot, { recursive: true });
      await Promise.all([
        writeFile(
          join(pkgRoot, "package.json"),
          JSON.stringify({
            exports: { "./dotted": "./src/dotted.ts" },
            name: "@repo/enrichment",
            type: "module",
          }),
        ),
        writeFile(
          join(pkgRoot, "src", "dotted.ts"),
          'import dep from "dotted-cjs-dep";\nexport const readDotted = () => dep.read();\n',
        ),
        writeFile(
          join(depRoot, "package.json"),
          JSON.stringify({ main: "index.js", name: "dotted-cjs-dep" }),
        ),
        writeFile(
          join(depRoot, "index.js"),
          'const helper = require("./dotted.helper");\nmodule.exports = { read: () => helper.value };\n',
        ),
        writeFile(
          join(depRoot, "dotted.helper.js"),
          'module.exports = { value: "cjs-dotted-basename" };\n',
        ),
      ]);
      await mkdir(join(app.appRoot, "node_modules", "@repo"), { recursive: true });
      await symlink(pkgRoot, join(app.appRoot, "node_modules", "@repo", "enrichment"), "junction");

      const ns = await loadAuthoredModuleNamespace(join(app.appRoot, "agent", "tools", "entry.ts"));
      expect(ns.result).toBe("cjs-dotted-basename");
    } finally {
      await rm(workspaceRoot, { force: true, recursive: true });
    }
  });

  it("bundles symlinked workspace TypeScript packages with package-local tsconfig aliases and __dirname declarations", async () => {
    const app = await createAppRoot("eve-loader-workspace-ts-", {
      files: {
        "agent/tools/entry.ts": [
          'import { createRequire } from "node:module";',
          'import { dirname } from "node:path";',
          'import { fileURLToPath } from "node:url";',
          'import { lookup } from "@repo/enrichment/lookup";',
          "const __filename = fileURLToPath(import.meta.url);",
          "const __dirname = dirname(__filename);",
          "const require = createRequire(import.meta.url);",
          "export const result = { dir: typeof __dirname, req: typeof require, value: lookup() };",
        ].join("\n"),
        "tsconfig.json": JSON.stringify({
          compilerOptions: { baseUrl: ".", paths: { "@app/*": ["agent/*"] } },
        }),
      },
    });
    const workspaceRoot = await mkdtemp(join(tmpdir(), "eve-loader-workspace-ts-ws-"));

    try {
      const pkgRoot = join(workspaceRoot, "packages", "enrichment");
      const cjsDepRoot = join(pkgRoot, "node_modules", "cjs-dep");
      await mkdir(join(pkgRoot, "src", "internal"), { recursive: true });
      await mkdir(cjsDepRoot, { recursive: true });
      await Promise.all([
        writeFile(
          join(pkgRoot, "package.json"),
          JSON.stringify({
            exports: {
              "./lookup": {
                "eve-source": "./src/lookup.ts",
                default: "./dist/lookup.js",
              },
            },
            name: "@repo/enrichment",
            type: "module",
          }),
        ),
        writeFile(
          join(pkgRoot, "tsconfig.json"),
          JSON.stringify({
            compilerOptions: { baseUrl: ".", paths: { "@enrichment/*": ["src/internal/*"] } },
          }),
        ),
        writeFile(
          join(pkgRoot, "src", "lookup.ts"),
          [
            'import * as cjs from "cjs-dep";',
            'import { readInternal } from "@enrichment/client";',
            "cjs.check();",
            "export const lookup = () => readInternal();",
          ].join("\n"),
        ),
        writeFile(
          join(pkgRoot, "src", "internal", "client.ts"),
          'export const readInternal = () => "linked-alias-ok";\n',
        ),
        writeFile(
          join(cjsDepRoot, "package.json"),
          JSON.stringify({ main: "index.cjs", name: "cjs-dep" }),
        ),
        writeFile(
          join(cjsDepRoot, "index.cjs"),
          'module.exports = { check() { require("node:stream"); if (typeof __dirname !== "string") throw new Error("missing __dirname"); } };\n',
        ),
      ]);
      await mkdir(join(app.appRoot, "node_modules", "@repo"), { recursive: true });
      await symlink(pkgRoot, join(app.appRoot, "node_modules", "@repo", "enrichment"), "junction");

      const ns = await loadAuthoredModuleNamespace(join(app.appRoot, "agent", "tools", "entry.ts"));
      expect(ns.result).toEqual({ dir: "string", req: "function", value: "linked-alias-ok" });
    } finally {
      await rm(workspaceRoot, { force: true, recursive: true });
    }
  });

  it("preserves module initialization error causes and diagnoses Node-incompatible extensionless ESM separately from missing package files", async () => {
    const app = await createAppRoot("eve-loader-diagnostics-", {
      files: {
        "agent/tools/throws.ts": 'throw new Error("authored init boom");\n',
        "agent/channels/extless.ts":
          'import { matchRoute } from "compiler-sdk/server";\nexport const ok = matchRoute("/");\n',
        "node_modules/compiler-sdk/package.json": JSON.stringify({
          exports: { "./server": "./dist/server/index.js" },
          name: "compiler-sdk",
          type: "module",
        }),
        "node_modules/compiler-sdk/dist/server/index.js":
          'export { matchRoute } from "./routeMatcher";\n',
        "node_modules/compiler-sdk/dist/server/routeMatcher.js":
          "export const matchRoute = () => true;\n",
        "agent/tools/incomplete.ts": 'import "incomplete-sdk";\nexport const ok = true;\n',
        "node_modules/incomplete-sdk/package.json": JSON.stringify({
          exports: "./index.js",
          name: "incomplete-sdk",
          type: "module",
        }),
        "node_modules/incomplete-sdk/index.js": 'import "./generated";\n',
      },
    });

    const throwsPath = join(app.appRoot, "agent", "tools", "throws.ts");
    const initErr = await loadAuthoredModuleNamespace(throwsPath).catch((e: unknown) => e);
    expect(initErr).toBeInstanceOf(Error);
    expect((initErr as Error).message).toContain(
      `Failed to evaluate authored module:\n  ${throwsPath}`,
    );
    expect((initErr as Error).message).not.toContain("Failed to load an installed package:");
    expect((initErr as Error).cause).toMatchObject({ message: "authored init boom" });

    const extlessErr = await loadAuthoredModuleNamespace(
      join(app.appRoot, "agent", "channels", "extless.ts"),
    ).catch((e: unknown) => e);
    expect(extlessErr).toBeInstanceOf(Error);
    expect((extlessErr as Error).message).toContain(
      "Package: compiler-sdk (loaded outside the authored bundle)",
    );
    expect((extlessErr as Error).message).toContain("Import: dist/server/routeMatcher");
    expect((extlessErr as Error).message).toContain(
      "Node's ESM loader does not infer file extensions for relative imports.",
    );
    expect((extlessErr as Error).cause).toMatchObject({ code: "ERR_MODULE_NOT_FOUND" });

    const missingErr = await loadAuthoredModuleNamespace(
      join(app.appRoot, "agent", "tools", "incomplete.ts"),
    ).catch((e: unknown) => e);
    expect(missingErr).toBeInstanceOf(Error);
    expect((missingErr as Error).message).toContain(
      "Package: incomplete-sdk (loaded outside the authored bundle)",
    );
    expect((missingErr as Error).message).toContain("Missing: generated");
    expect((missingErr as Error).message).not.toContain("ESM loader does not infer");
    expect((missingErr as Error).cause).toMatchObject({ code: "ERR_MODULE_NOT_FOUND" });
  });

  it("compiles dynamic and inline workflow tools and rejects missing directives or workflow channel handlers", async () => {
    const app = await createAppRoot("eve-loader-workflow-", {
      files: {
        "agent/agent.ts":
          'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });\n',
        "agent/instructions.md": "Workflow test.\n",
        "agent/tools/dynamic_top_level.ts": [
          'import { defineDynamic, defineWorkflowTool } from "eve/tools";',
          'async function run() { "use workflow"; return 1; }',
          'const probe = defineWorkflowTool({ description: "Top-level", inputSchema: {}, execute: run });',
          "export default defineDynamic(() => ({ probe }));",
        ].join("\n"),
        "agent/tools/dynamic_inline.ts": [
          'import { defineDynamic, defineWorkflowTool } from "eve/tools";',
          'const probe = defineWorkflowTool({ description: "Inline", inputSchema: {}, async execute() { "use workflow"; return 2; } });',
          "export default defineDynamic(() => ({ probe }));",
        ].join("\n"),
        "agent/tools/dynamic_missing.ts": [
          'import { defineDynamic, defineWorkflowTool } from "eve/tools";',
          'export default defineDynamic(() => defineWorkflowTool({ description: "Missing", inputSchema: {}, async execute() { return 3; } }));',
        ].join("\n"),
      },
    });

    const topLevelNs = await loadAuthoredModuleNamespace(
      join(app.appRoot, "agent", "tools", "dynamic_top_level.ts"),
      { appRoot: app.appRoot },
    );
    const topLevelTools = (await dynamicEvaluate(topLevelNs.default as never)({} as never)) as {
      probe: { execute: unknown };
    };
    expect(readWorkflowFunctionId(topLevelTools.probe.execute)).toMatch(
      /^workflow\/\/\.\/agent\/tools\/dynamic_top_level\/\/run$/,
    );

    const inlineNs = await loadAuthoredModuleNamespace(
      join(app.appRoot, "agent", "tools", "dynamic_inline.ts"),
      { appRoot: app.appRoot },
    );
    const inlineTools = (await dynamicEvaluate(inlineNs.default as never)({} as never)) as {
      probe: { execute: unknown };
    };
    expect(readWorkflowFunctionId(inlineTools.probe.execute)).toMatch(
      /^workflow\/\/\.\/agent\/tools\/dynamic_inline\/\//,
    );

    await expect(
      loadAuthoredModuleNamespace(join(app.appRoot, "agent", "tools", "dynamic_missing.ts"), {
        appRoot: app.appRoot,
      }),
    ).rejects.toThrow('without "use workflow"');

    for (const [kind, file, source] of [
      [
        "channel",
        "agent/channels/probe.ts",
        [
          'import { defineChannel, POST } from "eve/channels";',
          'export default defineChannel({ routes: [POST("/probe", handler)] });',
          'async function handler() { "use workflow"; return new Response("Done"); }',
        ].join("\n"),
      ],
      [
        "schedule",
        "agent/schedules/probe.ts",
        [
          'import { defineSchedule } from "eve/schedules";',
          'export default defineSchedule({ cron: "0 9 * * *", run: handler });',
          'async function handler() { "use workflow"; }',
        ].join("\n"),
      ],
    ] as const) {
      const badCallbackApp = await createAppRoot(`eve-loader-workflow-${kind}-`, {
        files: {
          "agent/agent.ts":
            'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });\n',
          "agent/instructions.md": `${kind} test.\n`,
          [file]: source,
        },
      });
      await expect(buildStaticManifest({ startPath: badCallbackApp.appRoot })).rejects.toThrow(
        `"use workflow" is not supported on ${kind} callbacks`,
      );
    }
  });
});
