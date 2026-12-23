import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  createDiskRuntimeCompiledArtifactsSource,
  loadStaticAgentEntry,
  resolveSessionAgentFromSource,
} from "#execution/session/runtime-artifacts-source.js";
import { createRuntimeSession, withRuntimeSession } from "#execution/session/runtime-session.js";
import { createFrameworkModuleCandidates } from "#framework/sources/registry.js";
import { resolvePackageRoot } from "#internal/application/package.js";
import { compilePortableBundle } from "#internal/portable/portable.js";
import { createBundledAgentEntry } from "#public/internal/programmatic-source-loader.js";
import { BUNDLE_FORMAT_VERSION, IncompatibleBundleFormatError } from "#shared/bundle-format.js";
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
      data: ["hostMetadata", "nodeSlots", "staticResources"],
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
        "remoteAgents",
        "sandboxProviderName",
        "sandboxRevisionHash",
        "sandboxWorkspaces",
        "sourceComposition",
        "workspaceResourceRoot",
      ],
      filesystemBacking: ["externalDependencies", "kind", "sourcePath"],
      registryRevision: "eve:compiled-manifest-v54",
    });
    expect(entry).toContain(`const bundleFormatVersion = ${BUNDLE_FORMAT_VERSION};`);
    expect(BUNDLE_FORMAT_VERSION).toBe(2);

    const v2Root = await createDirectory("eve-bundle-contract-v2-load-");
    await mkdir(join(v2Root, "node_modules"), { recursive: true });
    await symlink(resolvePackageRoot(), join(v2Root, "node_modules", "eve"), "junction");
    await writeFile(join(v2Root, "package.json"), '{"name":"v2-run","type":"module"}\n');
    await mkdir(join(v2Root, ".eve", "compile"), { recursive: true });
    for (const file of ["agent-entry.mjs", "compile-metadata.json", "model-metadata.json"]) {
      await writeFile(
        join(v2Root, ".eve", "compile", file),
        await readFile(join(outDir, ".eve", "compile", file), "utf8"),
      );
    }
    const v2Source = createDiskRuntimeCompiledArtifactsSource(v2Root);
    await withRuntimeSession(createRuntimeSession("bundle-contract-v2"), async () => {
      const loaded = await loadStaticAgentEntry({ compiledArtifactsSource: v2Source });
      expect(loaded.agentConfig.model).toBe("openai/gpt-5");
      const agent = await resolveSessionAgentFromSource({ compiledArtifactsSource: v2Source });
      expect(agent.config?.model).toBe("openai/gpt-5");
    });
  });

  it("links v1 portable bundles importing createBundledAgentEntry and surfaces IncompatibleBundleFormatError", async () => {
    const v1Root = await createDirectory("eve-bundle-contract-v1-");
    await mkdir(join(v1Root, "node_modules"), { recursive: true });
    await symlink(resolvePackageRoot(), join(v1Root, "node_modules", "eve"), "junction");
    await writeFile(join(v1Root, "package.json"), '{"name":"v1-legacy","type":"module"}\n');
    await mkdir(join(v1Root, ".eve", "compile"), { recursive: true });
    await writeFile(
      join(v1Root, ".eve", "compile", "agent-entry.mjs"),
      [
        'import { createBundledAgentEntry } from "eve/internal/programmatic-source-loader";',
        "export const createAgentEntry = (data) =>",
        "  createBundledAgentEntry({",
        "    hostMetadata: data.hostMetadata,",
        "    nodes: {},",
        "  });",
        "export const bundleFormatVersion = 1;",
        "export const agentEntryData = { hostMetadata: {}, nodes: {} };",
        "",
      ].join("\n"),
    );

    const v1Source = createDiskRuntimeCompiledArtifactsSource(v1Root);
    await withRuntimeSession(createRuntimeSession("bundle-contract-v1"), async () => {
      await expect(
        loadStaticAgentEntry({ compiledArtifactsSource: v1Source }),
      ).rejects.toMatchObject({
        actualVersion: 1,
        expectedVersion: 2,
        name: "IncompatibleBundleFormatError",
      });

      await expect(
        resolveSessionAgentFromSource({ compiledArtifactsSource: v1Source }),
      ).rejects.toBeInstanceOf(IncompatibleBundleFormatError);
    });

    expect(() => createBundledAgentEntry()).toThrow(IncompatibleBundleFormatError);
    try {
      createBundledAgentEntry();
    } catch (error) {
      expect(error).toMatchObject({
        actualVersion: 1,
        expectedVersion: BUNDLE_FORMAT_VERSION,
        name: "IncompatibleBundleFormatError",
      });
    }
  });
});
