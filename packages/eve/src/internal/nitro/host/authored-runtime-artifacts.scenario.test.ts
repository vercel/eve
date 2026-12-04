import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

import type { CompiledModuleMap } from "#compiler/module-map.js";
import {
  createApplicationBuildWorkspace,
  removeApplicationBuildWorkspace,
} from "#internal/application/build-workspace.js";
import { prepareProductionApplicationHost } from "#internal/nitro/host/prepare-application-host.js";
import { useScenarioApp } from "#internal/testing/scenario-app.js";

describe("authored runtime artifacts", () => {
  const scenarioApp = useScenarioApp();

  it("keeps compile-only asset imports out of the production module map and loads runtime assets from a foreign cwd", async () => {
    const app = await scenarioApp({
      files: {
        "assets/runtime.bin": "BINARY",
        "assets/runtime.txt": "runtime text\n",
        "agent/agent.ts":
          'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });\n',
        "agent/instructions.ts": [
          'import { appendFileSync } from "node:fs";',
          'import prompt from "../prompts/cse.md?raw";',
          "const logPath = process.env.EVE_TEST_INSTRUCTIONS_LOG;",
          'if (logPath == null) throw new Error("missing instructions log path");',
          'appendFileSync(logPath, "evaluated\\n");',
          "export default { content: prompt };",
          "",
        ].join("\n"),
        "agent/tools/read_assets.ts": [
          'import binary from "../../assets/runtime.bin";',
          'import text from "../../assets/runtime.txt?raw";',
          "export default {",
          '  description: "Read bundled assets.",',
          "  execute: () => ({ binary, text }),",
          "};",
          "",
        ].join("\n"),
        "prompts/cse.md": "CSE system prompt\n",
      },
      installDependencies: true,
      name: "authored-runtime-assets",
    });
    const lifecycleLogPath = join(app.appRoot, "instructions-evaluations.log");
    const workspace = await createApplicationBuildWorkspace(app.appRoot);
    const foreignCwd = await mkdtemp(join(tmpdir(), "eve-foreign-cwd-"));
    const previousCwd = process.cwd();
    const previousLogPath = process.env.EVE_TEST_INSTRUCTIONS_LOG;
    process.env.EVE_TEST_INSTRUCTIONS_LOG = lifecycleLogPath;

    try {
      const productionHost = await prepareProductionApplicationHost(workspace);
      const manifest = productionHost.compileResult.manifest;
      const instructions = manifest.instructions.find(
        (entry) => entry.logicalPath === "instructions.ts",
      )!;
      const tool = manifest.tools.find((entry) => entry.name === "read_assets")!;

      expect(manifest.bindings[instructions.sourceId]?.usage).toEqual({
        compile: true,
        runtimeEntry: false,
      });
      expect(await readFile(lifecycleLogPath, "utf8")).toBe("evaluated\n");

      process.chdir(foreignCwd);
      const productionModulePath = join(
        workspace.host.artifactsDir,
        "compiled-artifacts-module-map.mjs",
      );
      const productionNamespace = (await import(
        `${pathToFileURL(productionModulePath).href}?scenario=foreign-cwd`
      )) as { readonly default: CompiledModuleMap };
      const productionMap = productionNamespace.default;
      const productionRoot = productionMap.nodes.__root__;
      if (productionRoot === undefined) {
        throw new Error("Expected root module-map scope.");
      }

      expect(productionRoot.modules[instructions.sourceId]).toBeUndefined();
      expect(await executeAssetTool(productionMap, tool.sourceId)).toEqual({
        binary: "data:application/octet-stream;base64,QklOQVJZ",
        text: "runtime text\n",
      });
      expect(await readFile(lifecycleLogPath, "utf8")).toBe("evaluated\n");
    } finally {
      process.chdir(previousCwd);
      if (previousLogPath === undefined) delete process.env.EVE_TEST_INSTRUCTIONS_LOG;
      else process.env.EVE_TEST_INSTRUCTIONS_LOG = previousLogPath;
      await Promise.all([
        removeApplicationBuildWorkspace(workspace),
        rm(foreignCwd, { force: true, recursive: true }),
      ]);
    }
  });

  it("prepares provider-directory instrumentation with bundled assets for production", async () => {
    const app = await scenarioApp({
      files: {
        "agent/agent.ts": [
          "import { defineAgent } from 'eve';\nexport default defineAgent({",
          '  model: "openai/gpt-5.4",',
          "});",
          "",
        ].join("\n"),
        "agent/instrumentation/otel.ts": [
          'import marker from "../../assets/provider.txt?raw";',
          "export default { marker };",
          "",
        ].join("\n"),
        "agent/instructions.md": "Use the configured model.\n",
        "assets/provider.txt": "provider asset\n",
      },
      name: "provider-runtime-assets",
    });
    const workspace = await createApplicationBuildWorkspace(app.appRoot);

    try {
      const productionHost = await prepareProductionApplicationHost(workspace);
      const productionProviderPath =
        productionHost.compiledArtifacts.instrumentationSourcePaths?.[0];
      expect(productionProviderPath).toBe(
        join(workspace.host.artifactsDir, "compiled-artifacts-instrumentation-otel.mjs"),
      );
      expect(productionProviderPath).not.toContain(join(app.appRoot, "agent", "instrumentation"));

      const productionProvider = await import(
        `${pathToFileURL(productionProviderPath!).href}?target=production`
      );
      expect(productionProvider.default.marker).toBe("provider asset\n");
    } finally {
      await removeApplicationBuildWorkspace(workspace);
    }
  });
});

async function executeAssetTool(moduleMap: CompiledModuleMap, sourceId: string): Promise<unknown> {
  const namespace = moduleMap.nodes.__root__?.modules[sourceId] as
    | { readonly default?: { readonly execute?: () => unknown } }
    | undefined;
  if (namespace?.default?.execute === undefined) throw new Error("Asset tool is not executable.");
  return await namespace.default.execute();
}
