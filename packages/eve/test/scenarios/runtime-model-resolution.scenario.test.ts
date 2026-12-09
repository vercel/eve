import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { compileAgent } from "../../src/compiler/compile-agent.js";
import { BOOTSTRAP_RUNTIME_MODEL_ID } from "../../src/runtime/agent/bootstrap.js";
import { TEST_DEFAULT_MODEL_ID } from "../../src/internal/testing/app-harness.js";
import { resolveBootstrapRuntimeModel } from "../../src/runtime/agent/bootstrap-model.js";
import { createMockAuthoredRuntimeModel } from "../../src/runtime/agent/mock-model-adapter.js";
import { resolveRuntimeModelReference } from "../../src/runtime/agent/resolve-model.js";
import { MODEL_HELPERS } from "../../src/shared/model-helper.js";
import { createDiskRuntimeCompiledArtifactsSource } from "../../src/runtime/compiled-artifacts-source.js";
import { getCompiledRuntimeAgentBundle } from "../../src/runtime/sessions/compiled-agent-cache.js";
import { useTemporaryAppRoots } from "../../src/internal/testing/use-temporary-app-roots.js";

const createAppRoot = useTemporaryAppRoots();

const APP_ROOT_OPTIONS = { packageName: "runtime-model-resolution-test-agent" } as const;

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("runtime model resolution", () => {
  it.each(["openai", "anthropic"] as const)(
    "compiles and rehydrates the eve %s helper without capturing credentials",
    async (helper) => {
      const { module, defaultModel } = MODEL_HELPERS[helper];
      vi.stubEnv("NODE_ENV", "development");
      vi.stubEnv(
        helper === "openai" ? "OPENAI_API_KEY" : "ANTHROPIC_API_KEY",
        "compile-must-not-capture-this-key",
      );
      const { agentRoot, appRoot } = await createAppRoot("eve-direct-model-", APP_ROOT_OPTIONS);
      await writeFile(
        join(agentRoot, "agent.ts"),
        `import { defineAgent } from "eve";\nimport { ${helper} } from "${module}";\nexport default defineAgent({ model: ${helper}(), modelContextWindowTokens: 100000 });\n`,
      );
      await writeFile(join(agentRoot, "instructions.md"), "Help Alice get started.\n");
      const compiled = await compileAgent({ startPath: appRoot });
      const bundle = await getCompiledRuntimeAgentBundle({
        compiledArtifactsSource: {
          appRoot,
          graph: compiled.graph,
          hostMetadata: compiled.hostMetadata,
          id: `direct-model-${helper}`,
          kind: "memory",
          metadata: compiled.metadata,
          modelMetadata: compiled.modelMetadata!,
        },
      });
      expect(JSON.stringify(bundle.turnAgent)).not.toContain("compile-must-not-capture-this-key");
      if (!bundle.turnAgent.model) throw new Error("Expected a compiled model");
      const model = await resolveRuntimeModelReference(bundle.turnAgent.model, {
        graph: bundle.graph,
        nodeId: bundle.nodeId,
      });
      expect(model).toMatchObject({ modelId: defaultModel });
    },
  );

  it("keeps the bootstrap sentinel separate from the default authored runtime model", () => {
    expect(BOOTSTRAP_RUNTIME_MODEL_ID).not.toBe(TEST_DEFAULT_MODEL_ID);
    expect(
      resolveBootstrapRuntimeModel({
        id: TEST_DEFAULT_MODEL_ID,
      }),
    ).toBeNull();
  });

  it("forces authored runtime models onto the deterministic mock path in tests", async () => {
    vi.stubEnv("NODE_ENV", "test");

    const reference = {
      id: TEST_DEFAULT_MODEL_ID,
    } as const;

    expect(await resolveRuntimeModelReference(reference)).toBe(
      createMockAuthoredRuntimeModel(reference),
    );
  });

  it("resolves authored runtime models through the real provider path outside tests", async () => {
    vi.stubEnv("NODE_ENV", "development");

    const reference = {
      id: TEST_DEFAULT_MODEL_ID,
    } as const;

    expect(await resolveRuntimeModelReference(reference)).not.toBe(
      createMockAuthoredRuntimeModel(reference),
    );
  });

  it("rehydrates a source-backed model whose module uses a NodeNext TypeScript import", async () => {
    vi.stubEnv("NODE_ENV", "development");

    const { agentRoot, appRoot } = await createAppRoot(
      "eve-runtime-model-resolution-",
      APP_ROOT_OPTIONS,
    );

    await mkdir(join(agentRoot, "lib"), { recursive: true });
    await writeFile(join(agentRoot, "lib", "model.ts"), createModelModuleSource("root"));
    await writeFile(
      join(agentRoot, "agent.ts"),
      [
        'import { defineAgent } from "eve";',
        'import { weatherModel } from "./lib/model.js";',
        "",
        "export default defineAgent({",
        "  model: weatherModel,",
        "  modelOptions: {",
        "    providerOptions: {",
        "      testProvider: {",
        '        reasoning: "enabled",',
        "      },",
        "    },",
        "  },",
        "});",
        "",
      ].join("\n"),
    );
    await writeFile(join(agentRoot, "instructions.md"), "You are a precise weather assistant.\n");

    await compileAgent({
      startPath: appRoot,
    });

    const compiledArtifactsSource = createDiskRuntimeCompiledArtifactsSource(appRoot);
    const bundle = await getCompiledRuntimeAgentBundle({
      compiledArtifactsSource,
    });

    expect(bundle.turnAgent.model).toMatchObject({
      contextWindowTokens: expect.any(Number),
      id: "openai/gpt-4o-mini",
      providerOptions: {
        testProvider: {
          reasoning: "enabled",
        },
      },
      source: {
        sourceKind: "module",
        logicalPath: "agent.ts",
        sourceId: "agent.ts",
      },
    });

    if (bundle.turnAgent.model === undefined) throw new Error("expected a static model");
    const resolvedModel = await resolveRuntimeModelReference(bundle.turnAgent.model, {
      graph: bundle.graph,
      nodeId: bundle.nodeId,
    });

    expect(typeof resolvedModel).not.toBe("string");

    if (typeof resolvedModel === "string") {
      throw new Error("Expected a source-backed AI SDK model instance.");
    }

    expect(resolvedModel).toMatchObject({
      modelId: "gpt-4o-mini",
      provider: "openai",
      specificationVersion: "v3",
      testMarker: "root",
    });
  });

  it("resolves a child model from the active child module-map scope", async () => {
    vi.stubEnv("NODE_ENV", "development");

    const { agentRoot, appRoot } = await createAppRoot(
      "eve-runtime-child-model-resolution-",
      APP_ROOT_OPTIONS,
    );
    const childRoot = join(agentRoot, "subagents", "researcher");

    await mkdir(join(agentRoot, "lib"), { recursive: true });
    await mkdir(join(childRoot, "lib"), { recursive: true });
    await writeFile(join(agentRoot, "lib", "model.ts"), createModelModuleSource("root"));
    await writeFile(join(childRoot, "lib", "model.ts"), createModelModuleSource("child"));
    await writeFile(
      join(agentRoot, "agent.ts"),
      [
        'import { defineAgent } from "eve";',
        'import { weatherModel } from "./lib/model.js";',
        "",
        "export default defineAgent({ model: weatherModel });",
        "",
      ].join("\n"),
    );
    await writeFile(join(agentRoot, "instructions.md"), "You are the root agent.\n");
    await writeFile(
      join(childRoot, "agent.ts"),
      [
        'import { defineAgent } from "eve";',
        'import { weatherModel } from "./lib/model.js";',
        "",
        "export default defineAgent({",
        '  description: "Research one topic.",',
        "  model: weatherModel,",
        "});",
        "",
      ].join("\n"),
    );
    await writeFile(join(childRoot, "instructions.md"), "You are the research agent.\n");

    const compiled = await compileAgent({ startPath: appRoot });
    const compiledArtifactsSource = createDiskRuntimeCompiledArtifactsSource(appRoot);
    const childBundle = await getCompiledRuntimeAgentBundle({
      compiledArtifactsSource: {
        appRoot,
        graph: compiled.graph,
        hostMetadata: compiled.hostMetadata,
        id: "child-model",
        kind: "memory",
        metadata: compiled.metadata,
        modelMetadata: compiled.modelMetadata!,
      },
      nodeId: "subagents/researcher",
    });
    void compiledArtifactsSource;
    if (childBundle.turnAgent.model === undefined) throw new Error("expected a static model");
    const resolvedModel = await resolveRuntimeModelReference(childBundle.turnAgent.model, {
      graph: childBundle.graph,
      nodeId: childBundle.nodeId,
    });

    expect(resolvedModel).toMatchObject({
      modelId: "gpt-4o-mini",
      provider: "openai",
      specificationVersion: "v3",
      testMarker: "child",
    });
  });
});

function createModelModuleSource(testMarker: string): string {
  return [
    "export const weatherModel = {",
    '  specificationVersion: "v3",',
    '  provider: "openai",',
    '  modelId: "gpt-4o-mini",',
    `  testMarker: ${JSON.stringify(testMarker)},`,
    "  supportedUrls: {},",
    "  async doGenerate() {",
    '    throw new Error("not implemented");',
    "  },",
    "  async doStream() {",
    '    throw new Error("not implemented");',
    "  },",
    "};",
    "",
  ].join("\n");
}
