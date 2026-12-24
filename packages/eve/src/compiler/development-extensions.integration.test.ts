// @linux-only: built-in extension mount; virtual paths, compiled from memory
import { describe, expect, it } from "vitest";

import { buildStaticManifest } from "#compiler/build-manifest.js";
import {
  defaultDevelopmentExtensions,
  prepareDevelopmentExtensions,
} from "#compiler/development-extensions.js";
import { createStaticAgentEntrySource } from "#compiler/static-agent-entry.js";
import { createAgentSourceManifest } from "#discover/manifest.js";
import { useTemporaryAppRoots } from "#testing/use-temporary-app-roots.js";

const createAppRoot = useTemporaryAppRoots();

describe("development extensions", () => {
  it("mounts the built-in self-modification extension through buildStaticManifest and tags its ESM import", async () => {
    const app = await createAppRoot("eve-dev-ext-", {
      files: {
        "agent/agent.ts":
          'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });\n',
        "agent/instructions.md": "You are a helpful agent.\n",
      },
    });

    const result = await buildStaticManifest({
      developmentExtensions: defaultDevelopmentExtensions(),
      startPath: app.appRoot,
      writeToDisk: false,
    });

    expect(result.hostMetadata.subagents).toHaveLength(1);
    const subagent = result.hostMetadata.subagents[0]!;
    expect(subagent.name).toBe("self__modify");
    expect(subagent.owner).toMatchObject({ mountId: "extensions/self" });
    expect(result.hostMetadata.extensionMounts).toMatchObject([
      {
        mountId: "extensions/self",
        mountLogicalPath: "extensions/self.ts",
        namespace: "self",
        packageName: "eve",
      },
    ]);

    const subSlots = result.nodeSlots[subagent.nodeId]!;
    expect(Object.keys(subSlots.tools)).toEqual(
      expect.arrayContaining(["edit_file", "registry_add", "search_models", "search_registry"]),
    );
    expect(Object.keys(subSlots.tools)).not.toContain("publish");

    const generated = createStaticAgentEntrySource({
      agentEntryPath: result.paths.agentEntryPath,
      data: "inline",
      hostMetadata: result.hostMetadata,
      nodeSlots: result.nodeSlots,
      staticResources: result.staticResources,
    });
    expect(generated).toContain(
      "eve/extensions/self-modification/local?eve-mount=extensions%2Fself",
    );
  });

  it("does not replace or duplicate an authored self-modification mount", async () => {
    const authoredByPath = createAgentSourceManifest({
      agentId: "source-test",
      agentRoot: "/virtual/source-test/agent",
      appRoot: "/virtual/source-test",
    });
    authoredByPath.extensions.push({
      logicalPath: "extensions/self.ts",
      sourceId: "extensions/self.ts",
      sourceKind: "module",
    });
    const skippedByPath = await prepareDevelopmentExtensions({
      diagnostics: [],
      manifest: authoredByPath,
      nodeId: "__root__",
      selection: defaultDevelopmentExtensions(),
    });
    expect(skippedByPath.manifest.resolvedExtensions).toEqual([]);
    expect(skippedByPath.candidates).toEqual([]);

    const authoredBySpecifier = createAgentSourceManifest({
      agentId: "source-test",
      agentRoot: "/virtual/source-test/agent",
      appRoot: "/virtual/source-test",
    });
    authoredBySpecifier.resolvedExtensions.push({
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
    const skippedBySpecifier = await prepareDevelopmentExtensions({
      diagnostics: [],
      manifest: authoredBySpecifier,
      nodeId: "__root__",
      selection: defaultDevelopmentExtensions(),
    });
    expect(skippedBySpecifier.manifest.resolvedExtensions).toHaveLength(1);
    expect(skippedBySpecifier.candidates).toEqual([]);
  });
});
