// @linux-only: built-in extension mount; virtual paths, compiled from memory
import { describe, expect, it } from "vitest";

import { createAgentEntrySource } from "#compiler/agent-entry.js";
import { buildAgentGraphFromSource } from "#compiler/build-agent-graph.js";
import {
  defaultDevelopmentExtensions,
  prepareDevelopmentExtensions,
} from "#compiler/development-extensions.js";
import { createAgentSourceManifest } from "#discover/manifest.js";
import { declared } from "#compiler/types.js";

function manifest(appRoot = "/virtual/source-test") {
  return createAgentSourceManifest({
    agentId: "source-test",
    agentRoot: `${appRoot}/agent`,
    appRoot,
  });
}

describe("development extensions", () => {
  it("mounts the built-in self-modification extension at the root", async () => {
    const { graph, hostMetadata } = await buildAgentGraphFromSource(manifest(process.cwd()), {
      developmentExtensions: defaultDevelopmentExtensions(),
    });
    expect(hostMetadata.subagents).toHaveLength(1);
    const subagent = hostMetadata.subagents[0]!;
    expect(subagent.name).toBe("self__modify");

    expect(hostMetadata.extensionMounts).toMatchObject([
      {
        mountLogicalPath: "extensions/self.ts",
        mountId: "extensions/self",
        namespace: "self",
        packageName: "eve",
      },
    ]);
    expect(subagent.owner).toMatchObject({ mountId: "extensions/self" });
    const subNode = graph.nodesByNodeId.get(subagent.nodeId)!;
    expect(subNode.agent.tools.map((tool) => tool.name)).toEqual(
      expect.arrayContaining(["edit_file", "search_models", "search_registry"]),
    );
    expect(declared(subNode.agent, "tool").map((tool) => tool.slug)).toContain("registry_add");
    expect(declared(subNode.agent, "tool").map((tool) => tool.slug)).not.toContain("publish");
    expect(declared(subNode.agent, "instructions")).toHaveLength(1);

    const generated = createAgentEntrySource({
      agentEntryPath: "/virtual/source-test/.eve/compile/agent-entry.mjs",
      data: "inline",
      graph,
      hostMetadata,
    });
    expect(generated).toContain(
      "eve/extensions/self-modification/local?eve-mount=extensions%2Fself",
    );
  });

  it("does not replace an authored self-modification mount", async () => {
    const authored = manifest();
    authored.extensions.push({
      logicalPath: "extensions/self.ts",
      sourceId: "extensions/self.ts",
      sourceKind: "module",
    });

    const prepared = await prepareDevelopmentExtensions({
      diagnostics: [],
      manifest: authored,
      nodeId: "root",
      selection: defaultDevelopmentExtensions(),
    });

    expect(prepared.manifest.resolvedExtensions).toEqual([]);
    expect(prepared.candidates).toEqual([]);
  });

  it("does not duplicate an authored self-modification mount under another namespace", async () => {
    const authored = manifest();
    authored.resolvedExtensions.push({
      externalDependencies: [],
      manifest: createAgentSourceManifest({
        agentId: "self-modification",
        agentRoot: "/virtual/self-modification",
        appRoot: "/virtual",
      }),
      namespace: "self-modification",
      packageName: "eve",
      packageRoot: "/virtual/node_modules/eve",
      sourceRoot: "/virtual/node_modules/eve/dist/src/self-modification/extension",
      specifier: "eve/extensions/self-modification/local",
    });

    const prepared = await prepareDevelopmentExtensions({
      diagnostics: [],
      manifest: authored,
      nodeId: "root",
      selection: defaultDevelopmentExtensions(),
    });

    expect(prepared.manifest.resolvedExtensions).toHaveLength(1);
    expect(prepared.candidates).toEqual([]);
  });
});
