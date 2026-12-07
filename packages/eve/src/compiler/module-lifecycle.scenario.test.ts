import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { buildAgentGraphFromSource } from "#compiler/build-agent-graph.js";
import { discoverAgent } from "#discover/discover-agent.js";
import { useScenarioApp } from "#internal/testing/scenario-app.js";

describe("authored module lifecycle", () => {
  const scenarioApp = useScenarioApp();

  it("classifies static, dynamic, direct-model, and remote subagent configs", async () => {
    const app = await scenarioApp({
      files: {
        "agent/agent.mjs": `import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });\n`,
        "agent/subagents/direct-model/agent.mjs": [
          "const model = {",
          '  specificationVersion: "v3",',
          '  provider: "test-provider",',
          '  modelId: "direct-model",',
          "  async doGenerate() { return {}; },",
          "  async doStream() { return {}; },",
          "};",
          'import { defineAgent } from "eve";',
          "export default defineAgent({",
          '  description: "Uses a direct provider model.",',
          "  model,",
          "  modelContextWindowTokens: 8192,",
          "});",
          "",
        ].join("\n"),
        "agent/subagents/dynamic-model/agent.mjs": [
          'import { defineAgent, defineDynamic } from "eve";',
          "export default defineAgent({",
          '  description: "Chooses a model at runtime.",',
          '  model: defineDynamic(() => "openai/gpt-5.4"),',
          "});",
          "",
        ].join("\n"),
        "agent/subagents/dynamic/agent.mjs": [
          'import { defineAgent, defineDynamic } from "eve";',
          "export default defineDynamic(() =>",
          "  defineAgent({",
          '    description: "Dynamically available.",',
          '    model: "openai/gpt-5.4",',
          "  }),",
          ");",
          "",
        ].join("\n"),
        "agent/subagents/remote.mjs": [
          "export default {",
          '  description: "Calls a remote deployment.",',
          '  kind: "remote",',
          '  path: "/eve/v1/session",',
          '  url: "https://remote.example.com",',
          "};",
          "",
        ].join("\n"),
        "agent/subagents/static/agent.mjs": [
          'import { defineAgent } from "eve";',
          "export default defineAgent({",
          '  description: "Always available.",',
          '  model: "openai/gpt-5.4",',
          "});",
          "",
        ].join("\n"),
      },
      name: "module-lifecycle-subagents",
    });
    const discovered = await discoverAgent({
      agentRoot: join(app.appRoot, "agent"),
      appRoot: app.appRoot,
    });
    const { graph, hostMetadata } = await buildAgentGraphFromSource(discovered.manifest);
    const rootMeta = hostMetadata.nodes.__root__!;

    expect(rootMeta.bindings[graph.root.agent.config!.source!.sourceId]?.usage).toEqual({
      compile: true,
      runtimeEntry: false,
    });

    const staticSub = hostMetadata.subagents.find((node) => node.name === "static")!;
    expect(staticSub.configResolver).toBeUndefined();
    const staticNode = graph.nodesByNodeId.get(staticSub.nodeId)!;
    const staticMeta = hostMetadata.nodes[staticSub.nodeId]!;
    expect(staticMeta.bindings[staticNode.agent.config!.source!.sourceId]?.usage).toEqual({
      compile: true,
      runtimeEntry: false,
    });

    const dynamicSub = hostMetadata.subagents.find((node) => node.name === "dynamic")!;
    expect(dynamicSub.configResolver).toBeDefined();
    const dynamicMeta = hostMetadata.nodes[dynamicSub.nodeId]!;
    expect(dynamicMeta.bindings[dynamicSub.configResolver!.sourceId]?.usage).toEqual({
      compile: true,
      runtimeEntry: true,
    });

    for (const name of ["dynamic-model", "direct-model"]) {
      const sub = hostMetadata.subagents.find((candidate) => candidate.name === name)!;
      const node = graph.nodesByNodeId.get(sub.nodeId)!;
      const meta = hostMetadata.nodes[sub.nodeId]!;
      expect(meta.bindings[node.agent.config!.source!.sourceId]?.usage).toEqual({
        compile: true,
        runtimeEntry: true,
      });
    }

    expect(rootMeta.remoteAgents[0]?.binding.usage).toEqual({
      compile: true,
      runtimeEntry: true,
    });
  });
});
