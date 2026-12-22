import { afterEach, describe, expect, it, vi } from "vitest";

import type { DynamicContext } from "#dynamic/definition.js";
import { mockModel } from "#evals/mock-model.js";
import { formatLanguageModelGatewayId } from "#internal/runtime-model.js";
import { chatgpt, openai } from "#public/models/openai/index.js";
import type { RuntimeModelReference } from "#runtime/agent/bootstrap.js";
import {
  registerLiveRuntimeModel,
  resolveRuntimeModelReference,
} from "#runtime/agent/resolve-model.js";
import { inheritParentModel } from "#runtime/subagents/inherit-parent-model.js";

import {
  beforeModelCall,
  dynamicTools,
  evaluationError,
  definitionSession,
} from "./stack.fixtures.js";
import { defineInstructions } from "#definitions/authoring/instructions.js";
import { defineAgent } from "#definitions/authoring/agent.js";
import { defineHarness } from "#shared/harness-definition.js";
import { defineRemoteAgent } from "#definitions/authoring/remote-agent.js";
import { readDynamicSubagentSelections } from "./subagents.js";

const analyst = (description = "Analyzes the books.") =>
  defineAgent({ description, model: "openai/gpt-5.4" });

describe("dynamic subagents", () => {
  it("offers a returned agent as a tool, and omits one whose function returns null", async () => {
    const { ctx } = definitionSession({
      subagents: [
        { evaluate: () => analyst(), name: "analyst" },
        { evaluate: () => null, name: "auditor" },
      ],
    });
    await beforeModelCall(ctx);

    expect((await dynamicTools(ctx)).map(({ name }) => name)).toEqual(["analyst"]);
    expect(Object.keys(readDynamicSubagentSelections(ctx))).toEqual(["subagents/analyst"]);
  });

  it("keeps a tool: false agent selectable without offering it to the model", async () => {
    const { ctx } = definitionSession({
      subagents: [{ evaluate: () => analyst(), name: "analyst", tool: false }],
    });
    await beforeModelCall(ctx);

    expect(await dynamicTools(ctx)).toEqual([]);
    expect(readDynamicSubagentSelections(ctx)["subagents/analyst"]?.kind).toBe("subagent");
  });

  it("selects a remote agent with the URL it returns", async () => {
    const { ctx } = definitionSession({
      subagents: [
        {
          evaluate: () =>
            defineRemoteAgent({ description: "Finance.", url: "https://finance.example" }),
          name: "finance",
        },
      ],
    });
    await beforeModelCall(ctx);

    expect(readDynamicSubagentSelections(ctx)["subagents/finance"]).toMatchObject({
      kind: "remote",
      remoteAgent: { url: "https://finance.example" },
    });
  });

  it("reads the model the session chose", async () => {
    const seen: string[] = [];
    const { ctx } = definitionSession({
      model: { id: "openai/gpt-5.4" },
      subagents: [
        {
          evaluate: (ctx) => {
            seen.push(ctx.model.id);
            return null;
          },
          name: "analyst",
        },
      ],
    });
    await beforeModelCall(ctx);

    expect(seen).toEqual(["openai/gpt-5.4"]);
  });

  it("reads an async dynamic model chosen earlier in the same evaluation without a static default", async () => {
    const seen: string[] = [];
    const { ctx } = definitionSession({
      dynamicModel: async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        return "openai/gpt-5.4";
      },
      instructions: [
        {
          evaluate: (dynamicCtx) => {
            seen.push(`instructions:${dynamicCtx.model.id}`);
            return defineInstructions({ content: `Using ${dynamicCtx.model.id}` });
          },
          slug: "model-aware",
        },
      ],
      subagents: [
        {
          evaluate: (dynamicCtx) => {
            seen.push(`subagent:${dynamicCtx.model.id}`);
            return null;
          },
          name: "helper",
        },
      ],
    });

    await beforeModelCall(ctx);
    expect(seen.sort()).toEqual(["instructions:openai/gpt-5.4", "subagent:openai/gpt-5.4"]);
  });

  it.each([
    ["an authored tool's name", { toolNames: ["analyst"] }, 'collides with the tool "analyst"'],
    ["eve's namespace", { name: "eve" }, 'uses the reserved name "eve"'],
  ])("rejects %s", async (_name, input, message) => {
    const { name = "analyst", ...session } = input as { name?: string; toolNames?: string[] };
    const { ctx } = definitionSession({
      ...session,
      subagents: [{ evaluate: () => analyst(), name }],
    });
    expect(await evaluationError(ctx)).toContain(message);
  });

  it("points packaging configuration at the root agent", async () => {
    const { ctx } = definitionSession({
      subagents: [
        {
          evaluate: () =>
            defineAgent({
              build: { externalDependencies: ["duckdb"] },
              description: "Analyzes the books.",
              model: "openai/gpt-5.4",
            }),
          name: "analyst",
        },
      ],
    });
    expect(await evaluationError(ctx)).toContain(
      "Declare packaging configuration such as build.externalDependencies on the root agent",
    );
  });
});

describe("a dynamic subagent that runs its parent's model", () => {
  const agentSource = {
    exportName: undefined,
    logicalPath: "agent.ts",
    sourceId: "agent.ts",
    sourceKind: "module" as const,
  };
  const followsParent = (ctx: DynamicContext) =>
    inheritParentModel(defineAgent({ description: "Edits the agent.", model: ctx.model.id }));
  const namesParentId = (ctx: DynamicContext) =>
    defineAgent({ description: "Edits the agent.", model: ctx.model.id });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    { label: "chatgpt()", contextWindowTokens: 200_000, model: () => chatgpt() },
    { label: "openai()", contextWindowTokens: 400_000, model: () => openai("gpt-5.4") },
    { label: "mockModel", contextWindowTokens: 1_000_000, model: () => mockModel() },
  ])(
    "keeps a $label parent's provider across a restore",
    async ({ contextWindowTokens, model }) => {
      const instance = model();
      const parent: RuntimeModelReference = {
        contextWindowTokens,
        id: formatLanguageModelGatewayId(instance),
        source: agentSource,
      };
      const { ctx } = definitionSession({
        model: parent,
        subagents: [{ evaluate: followsParent, name: "editor" }],
      });
      await beforeModelCall(ctx);

      const selection = readDynamicSubagentSelections(ctx)["subagents/editor"];
      if (selection?.kind !== "subagent") throw new Error("Expected a local subagent.");
      const restored = JSON.parse(
        JSON.stringify(selection.agentConfig.model),
      ) as RuntimeModelReference;
      expect(restored).toEqual({ ...parent, sourceNodeId: "root" });

      vi.stubEnv("NODE_ENV", "production");
      const liveModelId = registerLiveRuntimeModel(instance);
      const graph = {
        nodesByNodeId: new Map([
          ["root", { agent: { config: { model: { ...parent, liveModelId } }, tools: [] } }],
        ]),
      };
      await expect(
        resolveRuntimeModelReference(restored, { graph, nodeId: "subagents/editor" }),
      ).resolves.toBe(instance);
    },
  );

  it("drops the parent's process-local live model so another process resolves it from the graph", async () => {
    const instance = openai("gpt-5.4");
    const durable: RuntimeModelReference = {
      contextWindowTokens: 400_000,
      id: formatLanguageModelGatewayId(instance),
      source: agentSource,
    };
    const { ctx } = definitionSession({
      model: { ...durable, liveModelId: "live-model:parent-process" },
      subagents: [{ evaluate: followsParent, name: "editor" }],
    });
    await beforeModelCall(ctx);

    const selection = readDynamicSubagentSelections(ctx)["subagents/editor"];
    if (selection?.kind !== "subagent") throw new Error("Expected a local subagent.");
    const restored = JSON.parse(
      JSON.stringify(selection.agentConfig.model),
    ) as RuntimeModelReference;
    expect(restored).toEqual({ ...durable, sourceNodeId: "root" });

    vi.stubEnv("NODE_ENV", "production");
    const graph = {
      nodesByNodeId: new Map([
        [
          "root",
          {
            agent: {
              config: { model: { ...durable, liveModelId: registerLiveRuntimeModel(instance) } },
              tools: [],
            },
          },
        ],
      ]),
    };
    await expect(
      resolveRuntimeModelReference(restored, { graph, nodeId: "subagents/editor" }),
    ).resolves.toBe(instance);
  });

  it("routes a model string equal to the parent's id through Gateway", async () => {
    const { ctx } = definitionSession({
      model: { contextWindowTokens: 200_000, id: "codex/gpt-5.5", source: agentSource },
      subagents: [{ evaluate: namesParentId, name: "editor" }],
    });
    await beforeModelCall(ctx);

    const selection = readDynamicSubagentSelections(ctx)["subagents/editor"];
    if (selection?.kind !== "subagent") throw new Error("Expected a local subagent.");
    expect(selection.agentConfig.model).not.toHaveProperty("source");
    expect(selection.agentConfig.model).not.toHaveProperty("sourceNodeId");
  });

  it("inherits a Gateway parent's id and window", async () => {
    const { ctx } = definitionSession({
      model: { contextWindowTokens: 1_000_000, id: "acme/custom-model" },
      subagents: [{ evaluate: followsParent, name: "editor" }],
    });
    await beforeModelCall(ctx);

    expect(readDynamicSubagentSelections(ctx)["subagents/editor"]).toMatchObject({
      agentConfig: { model: { contextWindowTokens: 1_000_000, id: "acme/custom-model" } },
    });
  });

  it("inherits nothing for a model the subagent names itself", async () => {
    const { ctx } = definitionSession({
      model: { contextWindowTokens: 200_000, id: "codex/gpt-5.5", source: agentSource },
      subagents: [{ evaluate: () => analyst(), name: "analyst" }],
    });
    await beforeModelCall(ctx);

    const selection = readDynamicSubagentSelections(ctx)["subagents/analyst"];
    if (selection?.kind !== "subagent") throw new Error("Expected a local subagent.");
    expect(selection.agentConfig.model).toEqual({
      contextWindowTokens: 400_000,
      id: "openai/gpt-5.4",
    });
  });

  it("still rejects a provider instance the subagent returns", async () => {
    const { ctx } = definitionSession({
      subagents: [
        {
          evaluate: () => defineAgent({ description: "Edits the agent.", model: chatgpt() }),
          name: "editor",
        },
      ],
    });
    expect(await evaluationError(ctx)).toContain("durable model selections must be serializable");
  });

  it("attaches captured messages onto resolver bindings only when ctx.messages() was read", async () => {
    const { ctx } = definitionSession({
      subagents: [
        {
          evaluate: async (evalCtx: { readonly messages: () => Promise<readonly unknown[]> }) => {
            await evalCtx.messages();
            return defineAgent({
              description: "Custom harness coder.",
              experimental: { harness: defineHarness({ instructions: "Be strict." }) },
              model: "openai/gpt-5.4",
            });
          },
          name: "coder",
        },
      ],
    });
    await beforeModelCall(ctx);

    const withBinding = readDynamicSubagentSelections(ctx)["subagents/coder"];
    expect(withBinding).toMatchObject({
      agentConfig: {
        experimental: {
          harness: {
            binding: { messages: [] },
            kind: "resolver",
            needsMessages: true,
          },
        },
      },
      kind: "subagent",
    });

    const withoutBinding = readDynamicSubagentSelections(ctx, { includeBindings: false })[
      "subagents/coder"
    ];
    expect(withoutBinding).toMatchObject({
      agentConfig: { experimental: { harness: { kind: "resolver", needsMessages: true } } },
    });
    expect(
      withoutBinding?.kind === "subagent" &&
        typeof withoutBinding.agentConfig.experimental?.harness === "object" &&
        "binding" in withoutBinding.agentConfig.experimental.harness,
    ).toBe(false);
  });
});
