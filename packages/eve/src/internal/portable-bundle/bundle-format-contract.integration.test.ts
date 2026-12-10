import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { compilePortableBundle } from "#internal/portable-bundle/portable-bundle.js";
import { createFrameworkModuleCandidates } from "#framework/sources/registry.js";
import { useTemporaryAppRoots, useTemporaryDirectories } from "#testing/use-temporary-app-roots.js";

const createAppRoot = useTemporaryAppRoots();
const createDirectory = useTemporaryDirectories();

const keysOf = (value: unknown): readonly string[] =>
  Object.keys(value as Record<string, unknown>).sort();

describe("bundle format contract, serialized data", () => {
  it("pins the keys of the agent entry data and the framework registry revision until BUNDLE_FORMAT_VERSION changes", async () => {
    const app = await createAppRoot("eve-bundle-contract-", {
      files: {
        "agent/agent.ts":
          'import { defineAgent } from "eve"; export default defineAgent({ model: "openai/gpt-5" });',
        "agent/instructions.md": "Be brief.\n",
        "agent/tools/ping.ts":
          'import { defineTool } from "eve/tools"; export default defineTool({ description: "Ping.", execute: async () => 1, inputSchema: { type: "object", properties: {} } });',
      },
    });
    const outDir = await createDirectory("eve-bundle-contract-out-");
    await compilePortableBundle({ startPath: app.appRoot, outDir, prewarmSandboxes: false });
    const entry = await readFile(join(outDir, ".eve", "compile", "agent-entry.mjs"), "utf8");
    const literal = entry.match(/const agentEntryData = ([\s\S]*?);\nexport \{/u)?.[1];
    if (literal === undefined) throw new Error("agent-entry.mjs has no agentEntryData");
    const data = new Function(`return ${literal}`)() as {
      hostMetadata: { nodes: Record<string, { bindings: Record<string, { backing: unknown }> }> };
    };
    const node = Object.values(data.hostMetadata.nodes)[0]!;
    const filesystemBinding = Object.values(node.bindings).find(
      (binding) => (binding.backing as { kind: string }).kind === "filesystem",
    )!;

    expect({
      data: keysOf(data),
      hostMetadata: keysOf(data.hostMetadata),
      node: keysOf(node),
      filesystemBacking: keysOf(filesystemBinding.backing),
      registryRevision: (
        createFrameworkModuleCandidates({ isRoot: true, nodeId: "root" })[0]!.backing as {
          revision: string;
        }
      ).revision,
    }).toEqual({
      data: ["hostMetadata", "nodes"],
      hostMetadata: [
        "agentName",
        "agentRoot",
        "appRoot",
        "diagnosticsSummary",
        "extensionMounts",
        "externalDependencies",
        "nodes",
        "subagents",
      ],
      node: [
        "agentRoot",
        "appRoot",
        "bindings",
        "channelRoutes",
        "extensionMounts",
        "externalDependencies",
        "modelRouting",
        "remoteAgents",
        "sandboxProviderName",
        "sandboxWorkspaces",
        "sourceComposition",
        "workspaceResourceRoot",
      ],
      filesystemBacking: ["externalDependencies", "kind", "sourcePath"],
      registryRevision: "eve:compiled-manifest-v54",
    });
  });
});
