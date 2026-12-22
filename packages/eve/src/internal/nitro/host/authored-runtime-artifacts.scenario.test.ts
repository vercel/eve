import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

import type { BundledAgentEntry } from "#shared/host-metadata.js";
import {
  createApplicationBuildWorkspace,
  removeApplicationBuildWorkspace,
} from "#internal/nitro/host/build-workspace.js";
import { prepareProductionApplicationHost } from "#internal/nitro/host/prepare-application-host.js";
import { useScenarioApp } from "#testing/scenario-app.js";

describe("authored runtime artifacts", () => {
  const scenarioApp = useScenarioApp();

  it("keeps compile-only asset imports out of the production agent entry and loads runtime assets from a foreign cwd", async () => {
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
          'import bytes from "../../assets/runtime.bin" with { type: "bytes" };',
          'import text from "../../assets/runtime.txt?raw";',
          'import textAttribute from "../../assets/runtime.txt" with { type: "text" };',
          "export default {",
          '  description: "Read bundled assets.",',
          "  execute: () => ({ binary, bytes: new TextDecoder().decode(bytes), text, textAttribute }),",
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
      const rootMeta = productionHost.compileResult.hostMetadata.nodes.__root__!;
      const instructions = productionHost.compileResult.graph.root.agent.instructions.find(
        (entry) => entry.logicalPath === "instructions.ts",
      )!;

      expect(rootMeta.bindings[instructions.sourceId]?.usage).toEqual({
        compile: true,
        runtimeEntry: false,
      });
      expect(await readFile(lifecycleLogPath, "utf8")).toBe("evaluated\n");

      process.chdir(foreignCwd);
      const productionEntryPath = join(
        workspace.host.artifactsDir,
        "compiled-artifacts-agent-entry.mjs",
      );
      const productionNamespace = (await import(
        `${pathToFileURL(productionEntryPath).href}?scenario=foreign-cwd`
      )) as { readonly createAgentEntry: (data: unknown) => BundledAgentEntry };
      const { agentEntryData } = JSON.parse(
        await readFile(join(workspace.host.artifactsDir, "compiled-artifacts-data.json"), "utf8"),
      ) as { readonly agentEntryData: unknown };
      const graph = await productionNamespace.createAgentEntry(agentEntryData).buildGraph();
      const tool = graph.root.agent.tools.find((entry) => entry.name === "read_assets")!;

      expect(await tool.execute!({}, {} as never)).toEqual({
        binary: "data:application/octet-stream;base64,QklOQVJZ",
        bytes: "BINARY",
        text: "runtime text\n",
        textAttribute: "runtime text\n",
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
