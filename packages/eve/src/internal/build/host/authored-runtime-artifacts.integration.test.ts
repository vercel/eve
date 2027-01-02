import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

import type { StaticAgentEntry } from "#execution/session/runtime-artifacts-source.js";
import {
  createApplicationBuildWorkspace,
  removeApplicationBuildWorkspace,
} from "#internal/build/host/build-workspace.js";
import {
  COMPILED_ARTIFACTS_AGENT_ENTRY_ID,
  COMPILED_ARTIFACTS_DATA_ID,
  compiledArtifactsInstrumentationSlotId,
} from "#internal/build/host/compiled-artifacts.js";
import { prepareProductionApplicationHost } from "#internal/build/host/prepare-application-host.js";
import { useTemporaryAppRoots } from "#testing/use-temporary-app-roots.js";

const createAppRoot = useTemporaryAppRoots();

describe("authored runtime artifacts", () => {
  it("bundles runtime assets (?raw, bytes, text) and provider instrumentation for production loading from a foreign cwd", async () => {
    const app = await createAppRoot("eve-authored-runtime-assets-", {
      files: {
        "assets/provider.txt": "provider asset\n",
        "assets/runtime.bin": "BINARY",
        "assets/runtime.txt": "runtime text\n",
        "agent/agent.ts":
          'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });\n',
        "agent/instructions.md": "Use the bundled tools.\n",
        "agent/instrumentation/otel.ts": [
          'import marker from "../../assets/provider.txt?raw";',
          "export default { marker };",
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
        ].join("\n"),
      },
      packageName: "authored-runtime-assets",
    });

    const workspace = await createApplicationBuildWorkspace(app.appRoot);
    const foreignCwd = await mkdtemp(join(tmpdir(), "eve-foreign-cwd-"));
    const previousCwd = process.cwd();

    try {
      const productionHost = await prepareProductionApplicationHost(workspace);
      const otelSlotId = compiledArtifactsInstrumentationSlotId("otel");
      expect(productionHost.compiledArtifacts.instrumentationSlots).toEqual(["otel"]);
      expect(productionHost.compiledArtifacts.virtualModules.has(otelSlotId)).toBe(true);

      const stagedDir = join(workspace.rootDir, "staged-test-modules");
      await mkdir(stagedDir, { recursive: true });
      const paths = new Map<string, string>();
      for (const id of productionHost.compiledArtifacts.virtualModules.keys()) {
        paths.set(id, join(stagedDir, id.startsWith("#eve/") ? id.slice("#eve/".length) : id));
      }
      await Promise.all(
        [...productionHost.compiledArtifacts.virtualModules.entries()].map(async ([id, source]) => {
          let linked = source;
          for (const [virtualId, filePath] of paths) {
            linked = linked.replaceAll(
              JSON.stringify(virtualId),
              JSON.stringify(pathToFileURL(filePath).href),
            );
          }
          await writeFile(paths.get(id)!, linked);
        }),
      );

      process.chdir(foreignCwd);
      const productionNamespace = (await import(
        `${pathToFileURL(paths.get(COMPILED_ARTIFACTS_AGENT_ENTRY_ID)!).href}?integration=foreign-cwd`
      )) as { readonly createAgentEntry: (data: unknown) => StaticAgentEntry };
      const { default: data } = (await import(
        `${pathToFileURL(paths.get(COMPILED_ARTIFACTS_DATA_ID)!).href}?integration=data`
      )) as { readonly default: { readonly agentEntryData: unknown } };
      const entry = productionNamespace.createAgentEntry(data.agentEntryData);
      const tool = entry.agentConfig.tools?.read_assets as {
        readonly execute: (input: unknown, ctx: unknown) => Promise<unknown> | unknown;
      };
      expect(await tool.execute({}, {})).toEqual({
        binary: "data:application/octet-stream;base64,QklOQVJZ",
        bytes: "BINARY",
        text: "runtime text\n",
        textAttribute: "runtime text\n",
      });

      const productionProvider = await import(
        `${pathToFileURL(paths.get(otelSlotId)!).href}?integration=provider`
      );
      expect(productionProvider.default.marker).toBe("provider asset\n");
    } finally {
      process.chdir(previousCwd);
      await Promise.all([
        removeApplicationBuildWorkspace(workspace),
        rm(foreignCwd, { force: true, recursive: true }),
      ]);
    }
  });
});
