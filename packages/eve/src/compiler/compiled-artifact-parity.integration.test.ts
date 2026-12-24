import { readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { buildStaticManifest, loadAgentConfigFromDirectory } from "#compiler/build-manifest.js";
import { AgentIdentityKey, DynamicSubagentAgentConfigKey } from "#context/keys.js";
import { prepareInitialEntry } from "#execution/initial-entry.js";
import {
  createBundledRuntimeCompiledArtifactsSource,
  createDiskRuntimeCompiledArtifactsSource,
  loadStaticAgentEntry,
  resolveSessionAgentFromSource,
  withBundledCompiledArtifacts,
} from "#execution/session/runtime-artifacts-source.js";
import { createRuntimeSession, withRuntimeSession } from "#execution/session/runtime-session.js";
import { deserializeContext, serializeContext } from "#execution/session/serialize-context.js";
import { sessionAgentFromConfig } from "#hosts/runtime/lower-agent-config.js";
import { isDefinedModel } from "#models/definition.js";
import { normalizeSkillPackage } from "#sandbox/skill-package.js";
import type { DynamicSubagentAgentConfig } from "#shared/dynamic-agent-config.js";
import type { NamedSkillDefinition } from "#shared/skill-definition.js";
import { useTemporaryAppRoots } from "#testing/use-temporary-app-roots.js";

vi.setConfig({ testTimeout: 60_000 });

const createAppRoot = useTemporaryAppRoots();

afterEach(() => {
  vi.restoreAllMocks();
});

function makeRunInput(message: string) {
  return {
    adapter: { kind: "http" as const },
    auth: null,
    channelName: "http",
    input: { message },
    requestId: "req-parity",
  };
}

const OPS_EXTENSION_FILES: Readonly<Record<string, string>> = {
  "node_modules/@acme/ops/package.json": JSON.stringify({
    eve: { extension: { dist: "extension", source: "source" } },
    exports: { ".": "./extension/extension.mjs" },
    name: "@acme/ops",
    type: "module",
  }),
  "node_modules/@acme/ops/extension/_manifest.json": JSON.stringify({
    builtWithEve: "0.0.0",
    contractMajor: 0,
    formatVersion: 3,
    kind: "eve-extension",
  }),
  "node_modules/@acme/ops/extension/extension.mjs": [
    'import { defineExtension } from "eve/extension";',
    "export default defineExtension({});",
  ].join("\n"),
  "node_modules/@acme/ops/extension/subagents/deployer/agent.mjs": [
    'import { defineAgent } from "eve";',
    'export default defineAgent({ description: "Deploys releases.", model: "openai/gpt-5.4" });',
  ].join("\n"),
  "node_modules/@acme/ops/extension/subagents/deployer/instructions.md": "Deploy safely.\n",
  "node_modules/@acme/ops/extension/subagents/deployer/tools/rollout.mjs": [
    'import { defineTool } from "eve/tools";',
    'export default defineTool({ description: "Roll out.", execute: async () => ({ ok: true }), inputSchema: { type: "object", properties: {} } });',
  ].join("\n"),
};

async function createMultiNodeApp() {
  const app = await createAppRoot("eve-compiled-parity-", {
    files: {
      ...OPS_EXTENSION_FILES,
      "agent/agent.ts": [
        'import { defineAgent } from "eve";',
        'import { defineModel } from "eve/models";',
        "export const rootModel = defineModel({",
        '  id: "openai/gpt-5.4",',
        '  authKey: "parity-auth",',
        '  auth: { getToken: async () => ({ token: "parity-token" }) },',
        "  create: () => ({",
        '    specificationVersion: "v4",',
        '    provider: "openai.responses",',
        '    modelId: "gpt-5.4",',
        "    doGenerate: async () => ({}),",
        "    doStream: async () => ({}),",
        "  }),",
        "});",
        "export default defineAgent({",
        '  description: "Root coordinator.",',
        "  model: rootModel,",
        "  approval: { tools: { dangerous: true } },",
        "  limits: { sessionUsage: ({ total }) => total.inputTokens >= 50_000 },",
        "});",
      ].join("\n"),
      "agent/instructions.md": "Coordinate tasks.\n",
      "agent/skills/triage/SKILL.md":
        "---\ndescription: Triage incidents.\n---\nRead references/guide.md.\n",
      "agent/skills/triage/references/guide.md": "Guide content v1.\n",
      "agent/skills/review.ts": [
        'import { defineSkill } from "eve/skills";',
        "export default defineSkill({",
        '  description: "Module code review skill.",',
        '  content: "Check types and tests.",',
        '  files: { "checklist.txt": "verify-types\\n" },',
        "});",
      ].join("\n"),
      "agent/sandbox/sandbox.ts": [
        'import { defineSandbox } from "eve/sandbox";',
        'import { JustBashSandbox } from "eve/sandbox/just-bash";',
        "export const environment = JustBashSandbox.environment();",
        "export default defineSandbox(() => environment.open());",
      ].join("\n"),
      "agent/tools/agent.ts": [
        'import { agent } from "eve/tools/agent";',
        'export default agent({ models: { fast: "openai/gpt-5.4-mini", smart: "openai/gpt-5.4" } });',
      ].join("\n"),
      "agent/extensions/ops.mjs": ['import ops from "@acme/ops";', "export default ops({});"].join(
        "\n",
      ),
      "agent/subagents/reviewer/agent.ts": [
        'import { defineAgent } from "eve";',
        'export default defineAgent({ description: "Reviews code.", model: "openai/gpt-5.4" });',
      ].join("\n"),
      "agent/subagents/reviewer/instructions.md": "Review carefully.\n",
      "agent/subagents/reviewer/tools/lint.ts": [
        'import { defineTool } from "eve/tools";',
        'export default defineTool({ description: "Lint.", execute: async () => ({ ok: true }), inputSchema: { type: "object", properties: {} } });',
      ].join("\n"),
      "agent/subagents/reviewer/subagents/security/agent.ts": [
        'import { defineAgent } from "eve";',
        'export default defineAgent({ description: "Audits security.", model: "openai/gpt-5.4" });',
      ].join("\n"),
      "agent/subagents/reviewer/subagents/security/instructions.md": "Audit threats.\n",
      "agent/subagents/worker/agent.ts": [
        'import { defineAgent, defineDynamic } from "eve";',
        'export default defineDynamic(() => defineAgent({ description: "Dynamic worker.", model: "openai/gpt-5.4" }));',
      ].join("\n"),
      "agent/subagents/worker/instructions.md": "Run dynamic work.\n",
      "agent/subagents/worker/tools/helper.ts": [
        'import { defineTool } from "eve/tools";',
        'export default defineTool({ description: "Helper.", execute: async () => ({ ok: true }), inputSchema: { type: "object", properties: {} } });',
      ].join("\n"),
      "agent/subagents/worker/sandbox/sandbox.ts": [
        'import { defineParentSandbox } from "eve/sandbox";',
        "export default defineParentSandbox();",
      ].join("\n"),
      "agent/subagents/partner.ts": [
        'import { defineDynamic, defineRemoteAgent } from "eve";',
        'export default defineDynamic(() => defineRemoteAgent({ description: "Partner.", url: "https://partner.example.com" }));',
      ].join("\n"),
    },
    packageName: "parity-root",
  });
  return app;
}

describe("direct vs durable compiled-artifact round-trip parity", () => {
  it("resolves root, static, grandchild, dynamic local, extension, and self-agent nodes identically across direct, disk, and bundled turn 1 + turn 2", async () => {
    const app = await createMultiNodeApp();
    const binaryAsset = new Uint8Array([0, 1, 2, 127, 255]);
    await writeFile(join(app.appRoot, "agent/skills/triage/references/asset.bin"), binaryAsset);
    let createdSkillSymlink = false;
    try {
      await symlink(
        "guide.md",
        join(app.appRoot, "agent/skills/triage/references/latest.md"),
        "file",
      );
      createdSkillSymlink = true;
    } catch {}
    const manifest = await buildStaticManifest({ startPath: app.appRoot });
    const directLoaded = await loadAgentConfigFromDirectory(join(app.appRoot, "agent"), {
      appRoot: app.appRoot,
    });
    const directSkills = directLoaded.config.skills as
      | Readonly<Record<string, NamedSkillDefinition>>
      | undefined;
    const directTriage = directSkills?.triage;
    expect(directTriage?.files?.["references/asset.bin"]).toEqual(binaryAsset);
    if (createdSkillSymlink) {
      expect(
        new TextDecoder().decode(directTriage?.files?.["references/latest.md"] as Uint8Array),
      ).toBe("Guide content v1.\n");
    }

    const materializedReviewSkill = await readFile(
      join(app.appRoot, ".eve/compile/workspace-resources/__root__/skills/review/SKILL.md"),
      "utf8",
    );
    expect(materializedReviewSkill).toContain("Check types and tests.");
    const materializedReviewChecklist = await readFile(
      join(app.appRoot, ".eve/compile/workspace-resources/__root__/skills/review/checklist.txt"),
      "utf8",
    );
    expect(materializedReviewChecklist).toBe("verify-types\n");
    const directRoot = sessionAgentFromConfig(directLoaded.config, {
      appRoot: app.appRoot,
      hostMetadata: directLoaded.hostMetadata,
      id: directLoaded.id,
      name: directLoaded.name,
    });

    const diskSource = createDiskRuntimeCompiledArtifactsSource(app.appRoot);

    const dynamicInheritedConfig: DynamicSubagentAgentConfig = {
      description: "Dynamic worker inheriting parent DefinedModel.",
      model: { contextWindowTokens: 400_000, credentialed: true, id: "openai/gpt-5.4" },
      reasoning: "medium",
    };
    const dynamicAlternateConfig: DynamicSubagentAgentConfig = {
      description: "Dynamic worker using gateway mini model.",
      model: { contextWindowTokens: 128_000, id: "openai/gpt-5.4-mini" },
      reasoning: "low",
    };

    await withRuntimeSession(createRuntimeSession("parity-disk"), async () => {
      const staticNodes = [
        { expectedName: "parity-root", expectedTools: ["agent"], nodeId: undefined },
        { expectedName: "reviewer", expectedTools: ["lint"], nodeId: "subagents/reviewer" },
        {
          expectedName: "security",
          expectedTools: [],
          nodeId: "subagents/reviewer::subagents/security",
        },
        {
          expectedName: "ops__deployer",
          expectedTools: ["rollout"],
          nodeId: "subagents/ops__deployer",
        },
      ] as const;

      for (const spec of staticNodes) {
        const directAgent =
          spec.nodeId === undefined
            ? directRoot
            : sessionAgentFromConfig(directLoaded.config, {
                appRoot: app.appRoot,
                hostMetadata: directLoaded.hostMetadata,
                id: directLoaded.id,
                nodeId: spec.nodeId,
              });

        const turn1 = await prepareInitialEntry(
          { compiledArtifactsSource: diskSource, nodeId: spec.nodeId },
          makeRunInput("turn 1"),
        );
        const turn2Ctx = await deserializeContext(turn1.serializedContext);
        const turn2Agent = await resolveSessionAgentFromSource({
          compiledArtifactsSource: diskSource,
          nodeId: spec.nodeId,
        });

        expect(turn1.agent.name).toBe(spec.expectedName);
        expect(turn1.agent.name).toBe(directAgent.name);
        expect(turn2Agent.name).toBe(spec.expectedName);
        expect(turn2Ctx.get(AgentIdentityKey)?.defaultModelId).toBe("openai/gpt-5.4");
        expect(turn1.agent.settings.limits?.sessionUsage).toBeDefined();
        expect(turn1.agent.config?.approval).toBeDefined();
        expect(turn2Agent.settings.limits?.sessionUsage).toBeDefined();
        expect(turn2Agent.config?.approval).toBeDefined();

        for (const toolName of spec.expectedTools) {
          expect(Object.keys(turn1.agent.config?.tools ?? {})).toContain(toolName);
          expect(Object.keys(directAgent.config?.tools ?? {})).toContain(toolName);
        }

        const [directHarness, turn1Harness, turn2Harness] = await Promise.all([
          directAgent.harness(),
          turn1.agent.harness(),
          turn2Agent.harness(),
        ]);
        expect(turn1Harness.layers.length).toBe(directHarness.layers.length);
        expect(turn2Harness.layers.length).toBe(directHarness.layers.length);
      }

      const rootTurn1 = await resolveSessionAgentFromSource({
        compiledArtifactsSource: diskSource,
      });
      const compiledSkills = rootTurn1.config?.skills as
        | Readonly<Record<string, NamedSkillDefinition>>
        | undefined;
      const compiledTriage = compiledSkills?.triage;
      expect(compiledTriage?.files?.["references/asset.bin"]).toBeInstanceOf(Uint8Array);
      expect(compiledTriage?.files?.["references/asset.bin"]).toEqual(binaryAsset);
      const normalizedCompiledTriage = normalizeSkillPackage({
        ...compiledTriage!,
        name: "triage",
      });
      const assetEntry = normalizedCompiledTriage.files.find(
        (f) => f.relativePath === "references/asset.bin",
      );
      expect(assetEntry?.content).toEqual(binaryAsset);
      expect(Object.keys(rootTurn1.config?.subagents ?? {})).toContain("partner");
      expect(Object.keys(directRoot.config?.subagents ?? {})).toContain("partner");
      const compiledFast = await rootTurn1.resolveModel!({
        id: "openai/gpt-5.4-mini",
        sourceModelOption: "fast",
      });
      const directFast = await directRoot.resolveModel!({
        id: "openai/gpt-5.4-mini",
        sourceModelOption: "fast",
      });
      expect(isDefinedModel(compiledFast)).toBe(false);
      expect(isDefinedModel(directFast)).toBe(false);
      expect(
        typeof compiledFast === "string"
          ? compiledFast
          : "modelId" in compiledFast
            ? compiledFast.modelId
            : undefined,
      ).toBe("openai/gpt-5.4-mini");
      expect(
        typeof directFast === "string"
          ? directFast
          : "modelId" in directFast
            ? directFast.modelId
            : undefined,
      ).toBe("openai/gpt-5.4-mini");

      const directDynamicRuntime = await directRoot.roster({}).childRuntime(
        {
          action: {
            callId: "call-dyn-1",
            description: dynamicInheritedConfig.description,
            input: {},
            kind: "subagent-call",
            name: "worker",
            nodeId: "subagents/worker",
            subagentName: "worker",
          },
          dynamicSubagentAgentConfig: dynamicInheritedConfig,
          kind: "local",
          source: { description: dynamicInheritedConfig.description, type: "local" },
        },
        {},
      );
      if (!("agent" in directDynamicRuntime) || directDynamicRuntime.agent === undefined) {
        throw new Error("Expected direct child agent.");
      }
      const directWorker = directDynamicRuntime.agent;

      const diskTurn1 = await prepareInitialEntry(
        {
          compiledArtifactsSource: diskSource,
          dynamicSubagentAgentConfig: dynamicInheritedConfig,
          nodeId: "subagents/worker",
        },
        makeRunInput("worker turn 1"),
      );
      expect(diskTurn1.agent.name).toBe("worker");
      expect(diskTurn1.agent.name).toBe(directWorker.name);
      expect(diskTurn1.agent.configResolver).toBe(true);
      expect(diskTurn1.agent.config?.description).toBe(dynamicInheritedConfig.description);
      expect(Object.keys(diskTurn1.agent.config?.tools ?? {})).toContain("helper");
      expect(diskTurn1.agent.settings.limits?.sessionUsage).toBeDefined();
      expect(diskTurn1.agent.config?.approval).toBeDefined();

      const directResolvedModel = await directWorker.resolveModel!({ id: "openai/gpt-5.4" });
      const diskTurn1ResolvedModel = await diskTurn1.agent.resolveModel!({ id: "openai/gpt-5.4" });
      expect(isDefinedModel(directResolvedModel)).toBe(true);
      expect(isDefinedModel(diskTurn1ResolvedModel)).toBe(true);

      const diskTurn1Sandbox = await diskTurn1.agent.sandbox();
      const directSandbox = await directWorker.sandbox();
      expect(diskTurn1Sandbox?.registry.sandbox.definition.kind).toBe("parent");
      expect(diskTurn1Sandbox?.registry.sandbox.inheritance?.definition.kind).toBe("independent");
      expect(directSandbox?.registry.sandbox.inheritance?.definition.kind).toBe("independent");

      const diskTurn2Ctx = await deserializeContext(diskTurn1.serializedContext);
      expect(diskTurn2Ctx.get(DynamicSubagentAgentConfigKey)).toEqual(dynamicInheritedConfig);
      expect(diskTurn2Ctx.get(AgentIdentityKey)?.defaultModelId).toBe("openai/gpt-5.4");
      expect(diskTurn2Ctx.get(AgentIdentityKey)?.name).toBe("worker");

      const diskTurn2Alt = await prepareInitialEntry(
        {
          compiledArtifactsSource: diskSource,
          dynamicSubagentAgentConfig: dynamicAlternateConfig,
          nodeId: "subagents/worker",
        },
        makeRunInput("worker alt turn 1"),
      );
      expect(diskTurn2Alt.agent.config?.description).toBe(dynamicAlternateConfig.description);
      const altModel = await diskTurn2Alt.agent.resolveModel!({ id: "openai/gpt-5.4-mini" });
      expect(isDefinedModel(altModel)).toBe(false);
      expect(
        typeof altModel === "string"
          ? altModel
          : "modelId" in altModel
            ? altModel.modelId
            : undefined,
      ).toBe("openai/gpt-5.4-mini");
      const diskTurn2AltCtx = await deserializeContext(diskTurn2Alt.serializedContext);
      expect(diskTurn2AltCtx.get(AgentIdentityKey)?.defaultModelId).toBe("openai/gpt-5.4-mini");

      await expect(
        prepareInitialEntry(
          { compiledArtifactsSource: diskSource, nodeId: "subagents/worker" },
          makeRunInput("missing config"),
        ),
      ).rejects.toThrow("Dynamic subagent execution requires a selected concrete agent config.");

      const missingConfigSerialized = { ...diskTurn1.serializedContext };
      delete missingConfigSerialized[DynamicSubagentAgentConfigKey.name];
      await expect(deserializeContext(missingConfigSerialized)).rejects.toThrow(
        "Dynamic subagent execution requires a selected concrete agent config.",
      );

      const loadedEntry = await loadStaticAgentEntry({ compiledArtifactsSource: diskSource });
      await withBundledCompiledArtifacts(
        {
          agentEntry: loadedEntry,
          modelMetadata: manifest.modelMetadata,
          sessionId: "parity-bundled",
        },
        async () => {
          const bundledSource = createBundledRuntimeCompiledArtifactsSource();
          const bundledTurn1 = await prepareInitialEntry(
            {
              compiledArtifactsSource: bundledSource,
              dynamicSubagentAgentConfig: dynamicInheritedConfig,
              nodeId: "subagents/worker",
            },
            makeRunInput("bundled worker turn 1"),
          );
          expect(bundledTurn1.agent.name).toBe("worker");
          expect(
            isDefinedModel(await bundledTurn1.agent.resolveModel!({ id: "openai/gpt-5.4" })),
          ).toBe(true);
          const bundledTurn2Ctx = await deserializeContext(bundledTurn1.serializedContext);
          expect(bundledTurn2Ctx.get(AgentIdentityKey)?.defaultModelId).toBe("openai/gpt-5.4");
          expect(bundledTurn2Ctx.get(AgentIdentityKey)?.name).toBe("worker");
          const reserialized = serializeContext(bundledTurn2Ctx);
          const bundledTurn3Ctx = await deserializeContext(reserialized);
          expect(bundledTurn3Ctx.get(AgentIdentityKey)?.defaultModelId).toBe("openai/gpt-5.4");
        },
      );
    });
  });
});
