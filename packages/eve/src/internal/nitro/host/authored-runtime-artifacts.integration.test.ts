// @linux-only: production host artifact bundling for runtime assets and instrumentation
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

import type { StaticAgentEntry } from "#execution/session/runtime-artifacts-source.js";
import {
  createApplicationBuildWorkspace,
  removeApplicationBuildWorkspace,
} from "#internal/nitro/host/build-workspace.js";
import { prepareProductionApplicationHost } from "#internal/nitro/host/prepare-application-host.js";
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
      const productionProviderPath =
        productionHost.compiledArtifacts.instrumentationSourcePaths?.[0];
      expect(productionProviderPath).toBe(
        join(workspace.host.artifactsDir, "compiled-artifacts-instrumentation-otel.mjs"),
      );
      expect(productionProviderPath).not.toContain(join(app.appRoot, "agent", "instrumentation"));

      process.chdir(foreignCwd);
      const productionEntryPath = join(
        workspace.host.artifactsDir,
        "compiled-artifacts-agent-entry.mjs",
      );
      const productionNamespace = (await import(
        `${pathToFileURL(productionEntryPath).href}?integration=foreign-cwd`
      )) as { readonly createAgentEntry: (data: unknown) => StaticAgentEntry };
      const { agentEntryData } = JSON.parse(
        await readFile(join(workspace.host.artifactsDir, "compiled-artifacts-data.json"), "utf8"),
      ) as { readonly agentEntryData: unknown };
      const entry = productionNamespace.createAgentEntry(agentEntryData);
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
        `${pathToFileURL(productionProviderPath!).href}?integration=provider`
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
