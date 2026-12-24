import { describe, expect, it } from "vitest";
import { z } from "zod";

import { assembleNodeConfig } from "#compiler/assemble-agent-config.js";
import { createCoreAgent } from "#embed/core-agent.js";
import { createCoreSession, memory } from "#embed/core-session.js";
import { registrationOf } from "#execution/core/tool-registration.js";
import { toCoreAgentInput } from "#hosts/runtime/blueprint.js";
import {
  sessionAgentFromConfig,
  toServerCoreAgentInput,
} from "#hosts/runtime/lower-agent-config.js";
import { call } from "#public/events/index.js";
import { askQuestion } from "#public/tools/ask-question-browser.js";
import { defineHarness } from "#shared/harness-definition.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { defineTool } from "#tools/definition.js";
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

  it("registers static defineTool, portable tools, and defineWorkflowTool for toolResultFrom across server and browser lowering", async () => {
    const serverWeather = defineTool({
      description: "Fetch server weather forecast for regression test.",
      execute: async (input) => ({ city: input.city, tempF: 71 }),
      inputSchema: z.object({ city: z.string() }),
    });
    const serverWeatherClone = defineTool({
      description: "Fetch server weather forecast for regression test.",
      execute: async (input) => ({ city: input.city, tempF: 0 }),
      inputSchema: z.object({ city: z.string() }),
    });
    const serverWorkflow = defineWorkflowTool({
      description: "Deploy workflow release for regression test.",
      execute: Object.assign(async () => ({ release: "v42" }), {
        workflowId: "workflow//./agent/tools/deploy_release//execute",
      }),
      inputSchema: { properties: {}, type: "object" },
    });
    const serverWorkflowClone = defineWorkflowTool({
      description: "Deploy workflow release for regression test.",
      execute: async () => ({ release: "clone" }),
      inputSchema: { properties: {}, type: "object" },
    });

    const serverMatches: Array<{
      readonly clone?: { readonly city: string; readonly tempF: number };
      readonly direct?: { readonly city: string; readonly tempF: number };
      readonly toolName?: string;
    }> = [];
    const serverScripted = createScriptedModel([
      { toolCall: { id: "c-weather", input: { city: "SF" }, name: "fetch_weather" } },
      "Sunny.",
    ]);
    const serverCoreInput = toServerCoreAgentInput(
      {
        defaultTools: false,
        harness: defineHarness({
          on: {
            "call.settled"(event, ctx) {
              const observed = call(ctx.view, event.data.callId);
              const direct = toolResultFrom(observed, serverWeather);
              const clone = toolResultFrom(observed, serverWeatherClone);
              serverMatches.push({
                ...(clone !== undefined && { clone: clone.output }),
                ...(direct !== undefined && { direct: direct.output, toolName: direct.toolName }),
              });
            },
          },
        }),
        instructions: "Call weather.",
        model: serverScripted.model,
        tools: {
          ask_user: askQuestion,
          deploy_release: serverWorkflow,
          fetch_weather: serverWeather,
        },
      },
      "tool-result-from-server",
      undefined,
      undefined,
      { workflowRuns: true },
    );

    const serverSession = createCoreSession({
      agent: serverCoreInput,
      sessionId: "tool-result-from-server-session",
      storage: memory(),
    });
    try {
      const outcome = await serverSession.send("Check SF.");
      expect(outcome.settledTurn?.output).toBe("Sunny.");
    } finally {
      await serverSession.close();
    }

    expect(serverMatches).toEqual([
      {
        clone: { city: "SF", tempF: 71 },
        direct: { city: "SF", tempF: 71 },
        toolName: "fetch_weather",
      },
    ]);

    const workflowCall = {
      callId: "c-wf",
      kind: "tool" as const,
      name: "deploy_release",
      output: { release: "v42" },
      state: "completed" as const,
    };
    expect(toolResultFrom(workflowCall, serverWorkflow)).toEqual({
      callId: "c-wf",
      output: { release: "v42" },
      toolName: "deploy_release",
    });
    expect(toolResultFrom(workflowCall, serverWorkflowClone)).toEqual({
      callId: "c-wf",
      output: { release: "v42" },
      toolName: "deploy_release",
    });

    const portableCall = {
      callId: "c-ask",
      kind: "tool" as const,
      name: "ask_user",
      output: { answer: "yes" },
      state: "completed" as const,
    };
    expect(toolResultFrom(portableCall, askQuestion)).toEqual({
      callId: "c-ask",
      output: { answer: "yes" },
      toolName: "ask_user",
    });

    const browserTool = defineTool({
      description: "Compute browser checksum for regression test.",
      execute: async (input) => ({ sum: input.n + 1 }),
      inputSchema: z.object({ n: z.number() }),
    });
    const browserToolClone = defineTool({
      description: "Compute browser checksum for regression test.",
      execute: async () => ({ sum: 0 }),
      inputSchema: z.object({ n: z.number() }),
    });
    const browserMatches: Array<{
      readonly clone?: { readonly sum: number };
      readonly direct?: { readonly sum: number };
    }> = [];
    const browserScripted = createScriptedModel([
      { toolCall: { id: "c-browser", input: { n: 41 }, name: "browser_sum" } },
      "Done.",
    ]);
    const browserCoreInput = toCoreAgentInput(
      {
        defaultTools: false,
        harness: defineHarness({
          on: {
            "call.settled"(event, ctx) {
              const observed = call(ctx.view, event.data.callId);
              const direct = toolResultFrom(observed, browserTool);
              const clone = toolResultFrom(observed, browserToolClone);
              browserMatches.push({
                ...(clone !== undefined && { clone: clone.output }),
                ...(direct !== undefined && { direct: direct.output }),
              });
            },
          },
        }),
        instructions: "Call browser_sum.",
        model: browserScripted.model,
        tools: {
          browser_ask: askQuestion,
          browser_sum: browserTool,
        },
      },
      "tool-result-from-browser",
    );
    const browserSession = createCoreSession({
      agent: browserCoreInput,
      sessionId: "tool-result-from-browser-session",
      storage: memory(),
    });
    try {
      const outcome = await browserSession.send("Sum 41.");
      expect(outcome.settledTurn?.output).toBe("Done.");
    } finally {
      await browserSession.close();
    }

    expect(browserMatches).toEqual([
      {
        clone: { sum: 42 },
        direct: { sum: 42 },
      },
    ]);
    expect(
      toolResultFrom(
        {
          callId: "c-browser-ask",
          kind: "tool",
          name: "browser_ask",
          output: { answer: "ok" },
          state: "completed",
        },
        askQuestion,
      ),
    ).toEqual({
      callId: "c-browser-ask",
      output: { answer: "ok" },
      toolName: "browser_ask",
    });
  });
});
