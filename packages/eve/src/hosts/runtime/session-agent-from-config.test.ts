import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { assembleNodeConfig } from "#compiler/assemble-agent-config.js";
import { ContextContainer } from "#context/container.js";
import { SessionIdKey } from "#context/keys.js";
import { chooseModel } from "#definitions/harness/stack.js";
import { createCoreAgent } from "#embed/core-agent.js";
import { createCoreSession, memory } from "#embed/core-session.js";
import { registrationOf } from "#execution/core/tool-registration.js";
import { enterSessionProjection } from "#harness/session-machine/current.js";
import { toCoreAgentInput } from "#hosts/runtime/blueprint.js";
import {
  sessionAgentFromConfig,
  toServerCoreAgentInput,
} from "#hosts/runtime/lower-agent-config.js";
import { createModelMetadata } from "#internal/model-catalog.js";
import { call } from "#public/events/index.js";
import { askQuestion as browserAskQuestion } from "#public/tools/ask-question-browser.js";
import { askQuestion as serverAskQuestion } from "#public/tools/ask-question.js";
import { defineHarness } from "#shared/harness-definition.js";
import type { JsonValue } from "#shared/json.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { defineTool } from "#tools/definition.js";
import { agent as agentTool } from "#tools/framework/agent-entry.js";
import { bash, type BashToolOutput } from "#tools/provided/bash.js";
import { toolResultFrom } from "#tools/result.js";
import { defineWorkflowTool } from "#tools/workflow-definition.js";

describe("sessionAgentFromConfig subagent inheritance and in-process delegation", () => {
  it("propagates root limits.sessionUsage to durable subagent sessions resolved by nodeId", () => {
    const rootLimit = ({ total }: { readonly total: { readonly inputTokens: number } }) =>
      total.inputTokens >= 1_000;
    const rootConfig = {
      id: "root-agent",
      limits: { sessionUsage: rootLimit },
      model: "openai/gpt-5.4",
      name: "root-agent",
      subagents: {
        worker: {
          description: "Background worker.",
          instructions: "Do work.",
          model: "openai/gpt-5.4",
          subagents: {
            leaf: {
              description: "Nested leaf.",
              instructions: "Finish leaf work.",
              model: "openai/gpt-5.4",
            },
          },
        },
      },
    } as const;

    const worker = sessionAgentFromConfig(rootConfig, {
      compiledArtifactsSource: { appRoot: "/virtual/app", kind: "disk" },
      nodeId: "subagents/worker",
    });
    expect(worker.settings.limits?.sessionUsage).toBe(rootLimit);

    const leaf = sessionAgentFromConfig(rootConfig, {
      compiledArtifactsSource: { appRoot: "/virtual/app", kind: "disk" },
      nodeId: "subagents/worker::subagents/leaf",
    });
    expect(leaf.settings.limits?.sessionUsage).toBe(rootLimit);
  });

  it("resolves in-process subagent childRuntime without double-lookup errors", async () => {
    const root = sessionAgentFromConfig({
      id: "root-agent",
      instructions: "root",
      model: "openai/gpt-5.4",
      name: "root-agent",
      subagents: {
        helper: {
          description: "Helps.",
          instructions: "child",
          model: "openai/gpt-5.4",
        },
      },
    });

    const childRuntime = await root.roster({}).childRuntime(
      {
        action: {
          callId: "call-1",
          description: "Helps.",
          input: {},
          kind: "subagent-call",
          name: "helper",
          nodeId: "subagents/helper",
          subagentName: "helper",
        },
        kind: "local",
        source: { description: "Helps.", type: "local" },
      },
      {},
    );
    expect(childRuntime).toBeDefined();
  });

  it("preserves root-only restrictions, workflowId, and endsTurn on compiled workflow tools", async () => {
    const compiledFn = Object.assign(async () => ({ ok: true }), {
      workflowId: "workflow//./agent/tools/deploy//execute",
    });
    const coreInput = toServerCoreAgentInput(
      {
        model: "openai/gpt-5.4",
        tools: {
          root_workflow: defineWorkflowTool({
            availableInSubagents: false,
            description: "Root-only compiled workflow tool.",
            endsTurn: true,
            execute: compiledFn,
            inputSchema: { properties: {}, type: "object" },
          }),
        },
      },
      "root-agent",
    );
    const layer = coreInput.postLayers?.find((l) => l.id === "inline:root-agent:web-search");
    expect(layer).toBeDefined();
    const resolved = await layer!.resolveTools!({} as never, async () => ({
      connections: [],
      entries: new Map(),
      skills: new Map(),
    }));
    const def = resolved.entries.get("root_workflow")?.definition;
    expect(def?.workflowId).toBe("workflow//./agent/tools/deploy//execute");
    expect(def?.availableInSubagents).toBe(false);
    expect(def?.rootOnly).toBe(true);
    expect(def?.behavior?.availability).toEqual(["root-session"]);
    expect(def?.endsTurn).toBe(true);
  });

  it("preserves compaction.modelContextWindowTokens through assembly, settings, and model lowering", async () => {
    const assembled = assembleNodeConfig(
      {
        channels: {},
        configSourceId: "agent.ts",
        connections: {},
        hooks: {},
        instructions: [],
        memory: {},
        name: "compact-agent",
        schedules: {},
        skills: {},
        subagents: {},
        tools: {},
      },
      new Map([
        [
          "agent.ts",
          {
            default: {
              compaction: {
                model: "custom/compact-model",
                modelContextWindowTokens: 32_000,
                threshold: 75,
              },
              model: "openai/gpt-5.4",
            },
          },
        ],
      ]),
      {},
      new Map(),
    );
    expect(assembled.compaction).toEqual({
      model: "custom/compact-model",
      modelContextWindowTokens: 32_000,
      threshold: 75,
    });

    const agent = sessionAgentFromConfig(assembled);
    expect(agent.settings.compaction?.model).toEqual({
      contextWindowTokens: 32_000,
      id: "custom/compact-model",
    });
    expect(agent.settings.compaction?.thresholdPercent).toBe(75);

    const coreInput = toServerCoreAgentInput(assembled, "compact-agent");
    expect(coreInput.compaction?.model).toEqual({
      contextWindowTokens: 32_000,
      id: "custom/compact-model",
    });
    const core = createCoreAgent(coreInput);
    const compactionLayer = core.harness.layers.find((l) => l.id === "eve.model.compaction");
    expect(compactionLayer).toBeDefined();
    const resolved = await compactionLayer!.resolveModel!(
      { where: { model: { purpose: "compaction" } } } as never,
      async () => ({ reference: { id: "fallback" } }),
    );
    expect(resolved?.reference).toEqual({
      contextWindowTokens: 32_000,
      id: "custom/compact-model",
    });

    const sdkCompactionModel = createScriptedModel(["Compact summary"]).model;
    const sdkCoreInput = toServerCoreAgentInput(
      {
        compaction: {
          model: sdkCompactionModel,
          modelContextWindowTokens: 48_000,
          threshold: 80,
        },
        model: "openai/gpt-5.4",
      },
      "sdk-compact-agent",
    );
    expect(sdkCoreInput.compaction?.model).toBeUndefined();
    const sdkCore = createCoreAgent(sdkCoreInput);
    const sdkCompactionLayer = sdkCore.harness.layers.find((l) => l.id === "eve.model.compaction");
    const sdkResolved = await sdkCompactionLayer!.resolveModel!(
      { where: { model: { purpose: "compaction" } } } as never,
      async () => ({ reference: { id: "fallback" } }),
    );
    expect(sdkResolved?.model).toBe(sdkCompactionModel);
    expect(sdkResolved?.reference.contextWindowTokens).toBe(48_000);
  });

  it.each([false, true] as const)(
    "preserves resumable registration with wrapped spec.start when lowering static bash overrides (workflowRuns=%s)",
    async (workflowRuns) => {
      const metadataOverride = defineTool({
        ...bash,
        description: "Custom bash description.",
      });
      const wrappedExecute = defineTool({
        ...bash,
        async execute(input, ctx) {
          return (await bash.execute(input, ctx)) as BashToolOutput;
        },
      });
      const coreInput = toServerCoreAgentInput(
        {
          model: "openai/gpt-5.4",
          tools: {
            bash_meta: metadataOverride,
            bash_wrapped: wrappedExecute,
          },
        },
        "bash-lowering-agent",
        undefined,
        undefined,
        { workflowRuns },
      );
      const core = createCoreAgent(coreInput);
      const toolsLayer = core.harness.layers.find(
        (layer) => layer.staticTools?.has("bash_meta") === true,
      );
      expect(toolsLayer?.staticTools).toBeDefined();

      const baseReg = registrationOf(bash);
      const metaDef = toolsLayer!.staticTools!.get("bash_meta")?.definition;
      expect(metaDef).toBeDefined();
      const metaReg = registrationOf(metaDef!);
      expect(metaReg).toMatchObject({
        canBackground: true,
        detaches: true,
        kind: "durable",
        onSteer: "keep",
      });
      if (metaReg?.kind === "durable" && baseReg?.kind === "durable") {
        expect(metaReg.spec?.start).toBe(baseReg.spec?.start);
      }

      const wrappedDef = toolsLayer!.staticTools!.get("bash_wrapped")?.definition;
      expect(wrappedDef).toBeDefined();
      const wrappedReg = registrationOf(wrappedDef!);
      expect(wrappedReg).toMatchObject({
        canBackground: true,
        detaches: true,
        kind: "durable",
        onSteer: "keep",
      });
      if (wrappedReg?.kind === "durable" && baseReg?.kind === "durable") {
        expect(wrappedReg.spec?.start).not.toBe(baseReg.spec?.start);
        expect(typeof wrappedReg.spec?.resume).toBe("function");
      }
    },
  );
});

describe("static toolResultFrom registration", () => {
  const completedCall = (name: string, output: JsonValue) => ({
    callId: `c-${name}`,
    kind: "tool" as const,
    name,
    output,
    state: "completed" as const,
  });

  it.each(["server", "browser"] as const)(
    "registers static defineTool, portable/resumable tools, and workflow tools across %s lowering",
    async (runtime) => {
      const description = `Compute ${runtime} weather forecast for regression test.`;
      const tool = defineTool({
        description,
        execute: async (input) => ({ city: input.city, tempF: 71 }),
        inputSchema: z.object({ city: z.string() }),
      });
      const clone = defineTool({
        description,
        execute: async (input) => ({ city: input.city, tempF: 0 }),
        inputSchema: z.object({ city: z.string() }),
      });
      const workflowTask = defineWorkflowTool({
        description: "Deploy workflow release for regression test.",
        inputSchema: { properties: {}, type: "object" },
        task: Object.assign(async () => ({ release: "v42" }), {
          workflowId: "workflow//./agent/tools/deploy_release//task",
        }),
      });
      const workflowTaskClone = defineWorkflowTool({
        description: "Deploy workflow release for regression test.",
        inputSchema: { properties: {}, type: "object" },
        task: async () => ({ release: "clone" }),
      });
      const modelsAgent = agentTool({ models: { "openai/gpt-5.4": "General reasoning" } });
      const askTool = runtime === "server" ? serverAskQuestion : browserAskQuestion;
      const askToolClone = defineTool({
        description: askTool.description,
        execute: async () => ({ answer: "clone" }),
        inputSchema: z.object({}),
      });

      const matches: Array<{
        readonly clone?: { readonly city: string; readonly tempF: number };
        readonly direct?: { readonly city: string; readonly tempF: number };
        readonly toolName?: string;
      }> = [];
      const scripted = createScriptedModel([
        { toolCall: { id: "c-weather", input: { city: "SF" }, name: `weather_${runtime}` } },
        "Sunny.",
      ]);
      const baseDef = {
        defaultTools: false,
        harness: defineHarness({
          on: {
            "call.settled"(event, ctx) {
              const observed = call(ctx.view, event.data.callId);
              const direct = toolResultFrom(observed, tool);
              const matchedClone = toolResultFrom(observed, clone);
              matches.push({
                ...(matchedClone !== undefined && { clone: matchedClone.output }),
                ...(direct !== undefined && { direct: direct.output, toolName: direct.toolName }),
              });
            },
          },
        }),
        instructions: "Call weather.",
        model: scripted.model,
      };
      const coreInput =
        runtime === "server"
          ? toServerCoreAgentInput(
              {
                ...baseDef,
                tools: {
                  ask_user: serverAskQuestion,
                  deploy_release: workflowTask,
                  model_agent: modelsAgent,
                  [`weather_${runtime}`]: tool,
                },
              },
              "tool-result-from-server",
              undefined,
              undefined,
              { workflowRuns: true },
            )
          : toCoreAgentInput(
              {
                ...baseDef,
                tools: {
                  ask_user: browserAskQuestion,
                  [`weather_${runtime}`]: tool,
                },
              },
              "tool-result-from-browser",
            );

      const session = createCoreSession({
        agent: coreInput,
        sessionId: `tool-result-from-${runtime}`,
        storage: memory(),
      });
      try {
        expect((await session.send("Check SF.")).settledTurn?.output).toBe("Sunny.");
      } finally {
        await session.close();
      }

      expect(matches).toEqual([
        {
          clone: { city: "SF", tempF: 71 },
          direct: { city: "SF", tempF: 71 },
          toolName: `weather_${runtime}`,
        },
      ]);

      const askObserved = completedCall("ask_user", { answer: "yes" });
      expect(toolResultFrom(askObserved, askTool)?.output).toEqual({ answer: "yes" });
      expect(toolResultFrom(askObserved, askToolClone)?.output).toEqual({ answer: "yes" });

      if (runtime === "server") {
        const wfObserved = completedCall("deploy_release", { release: "v42" });
        const directWf = toolResultFrom(wfObserved, workflowTask);
        expect(directWf?.output.release).toBe("v42");
        expect(toolResultFrom(wfObserved, workflowTaskClone)?.output.release).toBe("v42");

        const agentObserved = completedCall("model_agent", { output: "delegated" });
        expect(toolResultFrom(agentObserved, modelsAgent)?.output).toEqual({ output: "delegated" });
      }
    },
  );
});

describe("static model metadata hydration", () => {
  it("hydrates static turn and compaction models, preserves identity and overrides, and recovers from transient catalog errors", async () => {
    const metadata = createModelMetadata({
      catalog: {
        models: [
          {
            providers: [
              {
                contextWindowTokens: 1_000_000,
                maxOutputTokens: 1_000_000,
                provider: "google",
                providerModelId: "gemini-4-neon",
              },
            ],
            slug: "google/gemini-4-neon",
          },
          {
            providers: [
              {
                contextWindowTokens: 300_000,
                maxOutputTokens: 32_000,
                provider: "openai",
                providerModelId: "gpt-5.4",
              },
            ],
            slug: "openai/gpt-5.4",
          },
        ],
        providerAliases: {},
      },
      fetchedAt: "2026-12-25T00:00:00.000Z",
    });
    const ctx = new ContextContainer();
    ctx.set(SessionIdKey, "static-model-hydration");
    enterSessionProjection(ctx, undefined);
    const pick = async (
      stack: Awaited<ReturnType<ReturnType<typeof sessionAgentFromConfig>["harness"]>>,
      purpose: "turn" | "compaction" = "turn",
    ) =>
      chooseModel(stack, ctx, {
        container: ctx,
        mode: "evaluate",
        where: { model: { purpose } },
      });

    let attempts = 0;
    const flakyMetadata = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("transient catalog outage");
      return metadata;
    });
    const staticDef = {
      compaction: { model: "openai/gpt-5.4" },
      model: "google/gemini-4-neon",
      reasoning: "high" as const,
    };
    const core = createCoreAgent(
      toServerCoreAgentInput(staticDef, "gemini-agent", undefined, undefined, {
        modelMetadata: flakyMetadata,
      }),
    );
    expect(core.agentIdentity.defaultModelId).toBe("google/gemini-4-neon");
    expect((await pick(core.harness))?.reference.contextWindowTokens).toBeUndefined();
    const hydratedTurn = await pick(core.harness);
    expect(hydratedTurn?.reference).toMatchObject({
      contextWindowTokens: 1_000_000,
      id: "google/gemini-4-neon",
      maxOutputTokens: 1_000_000,
      reasoning: "high",
    });
    await pick(core.harness);
    expect(flakyMetadata).toHaveBeenCalledTimes(2);
    expect((await pick(core.harness, "compaction"))?.reference).toMatchObject({
      contextWindowTokens: 300_000,
      id: "openai/gpt-5.4",
      maxOutputTokens: 32_000,
    });

    const directSdk = createScriptedModel(["ok"], {
      modelId: "gemini-4-neon",
      provider: "google.generative-ai",
    }).model;
    const directChoice = await pick(
      await sessionAgentFromConfig(
        { model: directSdk },
        { modelMetadata: async () => metadata },
      ).harness(),
    );
    expect(directChoice?.model).toBe(directSdk);
    expect(directChoice?.reference).toMatchObject({
      contextWindowTokens: 1_000_000,
      id: "google/gemini-4-neon",
    });

    const gatewaySdk = createScriptedModel(["ok"], {
      modelId: "google/gemini-4-neon",
      provider: "gateway",
    }).model;
    const gatewayChoice = await pick(
      await sessionAgentFromConfig(
        { model: gatewaySdk },
        { modelMetadata: async () => metadata },
      ).harness(),
    );
    expect(gatewayChoice?.reference).toMatchObject({
      contextWindowTokens: 1_000_000,
      id: "google/gemini-4-neon",
    });

    const unusedMetadata = vi.fn(async () => metadata);
    const explicitChoice = await pick(
      await sessionAgentFromConfig(
        { model: "google/gemini-4-neon", modelContextWindowTokens: 96_000 },
        { modelMetadata: unusedMetadata },
      ).harness(),
    );
    expect(explicitChoice?.reference.contextWindowTokens).toBe(96_000);
    expect(unusedMetadata).not.toHaveBeenCalled();

    const overriddenChoice = await pick(
      await sessionAgentFromConfig(
        {
          harness: defineHarness({ model: () => "openai/gpt-5.4" }),
          model: "google/gemini-4-neon",
        },
        { modelMetadata: async () => metadata },
      ).harness(),
    );
    expect(overriddenChoice?.reference).toMatchObject({
      contextWindowTokens: 300_000,
      id: "openai/gpt-5.4",
      maxOutputTokens: 32_000,
    });
  });
});
