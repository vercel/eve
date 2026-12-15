import { describe, expect, it, vi } from "vitest";
import { z } from "#compiled/zod/index.js";

import { ContextContainer, contextStorage } from "#context/container.js";
import { SessionIdKey, SessionKey } from "#context/keys.js";
import { hasStage } from "#definitions/harness/stack.js";
import { createBareCoreAgent, createBareCoreSession } from "#embed/bare-core-agent.js";
import { createCoreAgent, defineTool as defineCoreTool } from "#embed/core-agent.js";
import { defaultToolsHarness } from "#embed/default-tools.js";
import { createKernel } from "#execution/core/kernel-host.js";
import { checkToolCallInput } from "#execution/tool-port/tool-call-io.js";
import { eventsOf } from "#harness/publication.js";
import { foldPublication } from "#harness/session-machine/current.js";
import { defineBuiltinDurableTool } from "#hosts/fenced/durable-tools.js";
import { createFencedActorRuntime } from "#hosts/fenced/fenced-actor.js";
import { createMemoryStorage } from "#hosts/fenced/storage.js";
import type { SessionEvent } from "#protocol/session-event.js";
import type { HarnessSession } from "#harness/types.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { defineHarness } from "#shared/harness-definition.js";
import { defineTool } from "#tools/definition.js";
import {
  isToolSchema,
  serializeModelInputSchema,
  UNSPECIFIED_INPUT_SCHEMA,
} from "#tools/schema.js";

async function runCoreTurn(core: ReturnType<typeof createCoreAgent>, message: string) {
  const sessionId = "core-session-1";
  const events: SessionEvent[] = [];
  const ctx = new ContextContainer();
  ctx.set(SessionIdKey, sessionId);
  ctx.setVirtualContext(SessionKey, {
    auth: { current: null, initiator: null },
    sessionId,
  } as never);
  const step = createKernel({
    ctx,
    handleEvent: async (publication) => {
      events.push(...eventsOf(publication));
      foldPublication(ctx, publication);
    },
    harness: core.harness,
    hostPorts: {},
    resolveModel: core.resolveModel,
  });
  const session: HarnessSession = {
    compaction: {},
    continuationToken: "core:1",
    history: [],
    sessionId,
  };
  return await contextStorage.run(ctx, async () => {
    let result = await step(session, { message });
    while (result.outcome.kind === "continue") result = await step(result.session);
    return { events, result };
  });
}

describe("createCoreAgent", () => {
  it("runs a real kernel turn with defineTool and defineHarness without any compiler", async () => {
    let originalCallMessages: unknown;
    const scripted = createScriptedModel([
      { toolCall: { id: "c1", input: { n: 21 }, name: "double" } },
      "The answer is 42.",
    ]);
    const { model } = scripted;

    const core = createCoreAgent({
      harness: defineHarness({
        async call(ctx, below) {
          if (scripted.callCount() > 0) return await below();
          originalCallMessages = ctx.request.messages;
          return await below({
            messages: [{ content: "Compute twice twenty-one.", role: "user" }],
          });
        },
        instructions: async (_ctx, below) => [...(await below()), "Be concise."],
        tools: async (_ctx, below) => {
          const { hidden: _hidden, ...rest } = await below();
          return rest;
        },
      }),
      instructions: "You are a math helper.",
      model,
      modelContextWindowTokens: 128_000,
      name: "core-math",
      tools: {
        double: defineTool({
          description: "Double a number.",
          execute: async ({ n }) => ({ result: n * 2 }),
          inputSchema: z.object({ n: z.number() }),
        }),
        hidden: defineTool({
          description: "Hidden tool.",
          execute: async () => "secret",
          inputSchema: UNSPECIFIED_INPUT_SCHEMA,
        }),
      },
    });

    const { result } = await runCoreTurn(core, "Double 21");
    expect(result.outcome).toEqual({ kind: "settled", turn: { output: "The answer is 42." } });
    expect(JSON.stringify(originalCallMessages)).toContain("Double 21");
    expect(JSON.stringify(scripted.calls[0]?.prompt)).toContain("Compute twice twenty-one.");
    expect(JSON.stringify(scripted.calls[0]?.prompt)).not.toContain("Double 21");
    expect(JSON.stringify(result.session.history)).toContain("Double 21");
    expect(JSON.stringify(result.session.history)).not.toContain("Compute twice twenty-one.");

    expect(scripted.callCount()).toBe(2);
    expect(JSON.stringify(scripted.calls[0]?.prompt)).toContain("You are a math helper.");
    expect(JSON.stringify(scripted.calls[0]?.prompt)).toContain("Be concise.");
    expect(JSON.stringify(scripted.calls[1]?.prompt)).toContain("42");
  });

  it("runs a harness-selected gateway model instead of the configured model object", async () => {
    const base = createScriptedModel(["from the base model"]);
    const selected = createScriptedModel(["from the selected model"]);
    const modelId = "openai/gpt-5.4-mini";
    vi.stubGlobal("AI_SDK_DEFAULT_PROVIDER", {
      languageModel(id: string) {
        if (id !== modelId) throw new Error(`Unexpected gateway model: ${id}`);
        return selected.model;
      },
    });
    try {
      const core = createCoreAgent({
        harness: defineHarness({ model: () => modelId }),
        model: base.model,
      });

      const { result } = await runCoreTurn(core, "hello");
      expect(result.outcome).toEqual({
        kind: "settled",
        turn: { output: "from the selected model" },
      });
      expect(base.callCount()).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("rejects call re-entry after success without publishing content a second time", async () => {
    const scripted = createScriptedModel(["The answer is 42."]);
    const rejected: unknown[] = [];
    const core = createCoreAgent({
      harness: defineHarness({
        async call(_ctx, below) {
          const result = await below();
          try {
            await below();
          } catch (error) {
            rejected.push(error);
          }
          return result;
        },
      }),
      model: scripted.model,
    });
    const { events, result } = await runCoreTurn(core, "hello");
    expect(result.outcome).toEqual({ kind: "settled", turn: { output: "The answer is 42." } });
    expect(rejected).toEqual([
      expect.objectContaining({
        message: expect.stringContaining("after a successful model attempt"),
      }),
    ]);
    expect(scripted.callCount()).toBe(1);
    expect(
      events.filter((event) => event.type === "content.completed" && event.data.kind === "text"),
    ).toHaveLength(1);
  });

  it("keeps names distinct in the source keys of tools sharing a description", () => {
    const definition = () =>
      defineCoreTool({
        description: "Look up an entry",
        execute: async () => "found",
        inputSchema: UNSPECIFIED_INPUT_SCHEMA,
      });
    const first = definition();
    const second = definition();
    createCoreAgent({ model: "openai/gpt-5.4", tools: { first, second } });
    const sourceKey = Symbol.for("eve.definition-source-key");
    const keyOf = (tool: object) => Reflect.get(tool, sourceKey);
    expect(keyOf(first)).toContain("first");
    expect(keyOf(second)).toContain("second");
  });

  it("runs a 6-line model fallback chain in defineHarness({ call }) end-to-end", async () => {
    const primary = createScriptedModel([
      () => {
        throw Object.assign(new Error("primary model down"), { isRetryable: false });
      },
    ]);
    const backup = createScriptedModel(["Answered by fallback model."]);
    const core = createCoreAgent({
      harness: defineHarness({
        async call(ctx, below) {
          try {
            return await below();
          } catch (error) {
            if (ctx.hasEmittedOutput) throw error;
            return await below({ model: backup.model });
          }
        },
      }),
      model: primary.model,
    });

    const { result } = await runCoreTurn(core, "Check order status.");
    expect(result.outcome).toEqual({
      kind: "settled",
      turn: { output: "Answered by fallback model." },
    });
    expect(primary.callCount()).toBe(1);
    expect(backup.callCount()).toBe(1);
  });

  it("advertises deferred tools directly when no catalog policy is active and gates optional catalogLayer on extends: false while keeping approval preLayers", async () => {
    const ordinaryScripted = createScriptedModel([
      { toolCall: { id: "c0", input: {}, name: "deferred_check" } },
      "Checked directly without catalog.",
    ]);
    const ordinaryCore = createCoreAgent({
      defaultTools: false,
      model: ordinaryScripted.model,
      tools: {
        deferred_check: defineTool({
          deferred: true,
          description: "Run a direct check.",
          execute: async () => "ok",
          inputSchema: UNSPECIFIED_INPUT_SCHEMA,
        }),
      },
    });
    const ordinaryTurn = await runCoreTurn(ordinaryCore, "Run check.");
    expect(ordinaryTurn.result.outcome).toEqual({
      kind: "settled",
      turn: { output: "Checked directly without catalog." },
    });
    expect((ordinaryScripted.calls[0]?.tools ?? []).map((tool) => tool.name)).toEqual([
      "deferred_check",
    ]);

    const catalogLayer = { id: "eve.catalog", label: "catalog" };
    const approvalLayer = { id: "inline-agent-approval", label: "approval" };
    const defaultWithCatalog = createCoreAgent({
      catalogLayer,
      defaultTools: false,
      model: createScriptedModel(["ok"]).model,
      preLayers: [approvalLayer],
    });
    const defaultLayerIds = defaultWithCatalog.harness.layers.map(({ id }) => id);
    expect(defaultLayerIds.slice(0, 2)).toEqual(["eve.catalog", "inline-agent-approval"]);

    const standaloneScripted = createScriptedModel([
      { toolCall: { id: "c1", input: {}, name: "deferred_check" } },
      "Checked standalone.",
    ]);
    const standaloneCore = createCoreAgent({
      catalogLayer,
      defaultTools: false,
      harness: defineHarness({ extends: false }),
      model: standaloneScripted.model,
      preLayers: [approvalLayer],
      tools: {
        deferred_check: defineTool({
          deferred: true,
          description: "Run a direct check.",
          execute: async () => "ok",
          inputSchema: UNSPECIFIED_INPUT_SCHEMA,
        }),
      },
    });
    const standaloneLayerIds = standaloneCore.harness.layers.map(({ id }) => id);
    expect(standaloneLayerIds).not.toContain("eve.catalog");
    expect(standaloneLayerIds).toContain("inline-agent-approval");

    const standaloneTurn = await runCoreTurn(standaloneCore, "Run check.");
    expect(standaloneTurn.result.outcome).toEqual({
      kind: "settled",
      turn: { output: "Checked standalone." },
    });
    expect((standaloneScripted.calls[0]?.tools ?? []).map((tool) => tool.name)).toEqual([
      "deferred_check",
    ]);
  });

  it("advertises closed built-in schemas, strips unknown keys, and fails closed on invalid inputs", async () => {
    const core = createCoreAgent({
      model: createScriptedModel(["ok"]).model,
      subagents: { helper: { description: "Help" } },
    });
    const sleep = core.tools.get("sleep")!;
    const ask = core.tools.get("ask_question")!;
    const agent = core.tools.get("agent")!;

    const toModel = (schema: unknown) => {
      if (!isToolSchema(schema)) throw new Error("Expected ToolSchema.");
      return serializeModelInputSchema(schema);
    };
    expect(toModel(sleep.inputSchema)).toMatchObject({ additionalProperties: false });
    expect(toModel(ask.inputSchema)).toMatchObject({
      additionalProperties: false,
      properties: { options: { items: { additionalProperties: false } } },
    });

    for (const [tool, input, expected] of [
      [sleep, { extra: "drop", seconds: 2 }, { seconds: 2 }],
      [
        ask,
        {
          extra: 1,
          options: [
            { extra: "drop", label: "A" },
            { description: undefined, label: "B" },
          ],
          question: "Pick",
        },
        {
          options: [{ label: "A" }, { description: undefined, label: "B" }],
          question: "Pick",
        },
      ],
      [agent, { extra: true, prompt: "Go", target: "helper" }, { prompt: "Go", target: "helper" }],
    ] as const) {
      expect(await checkToolCallInput(tool, input, "ok")).toEqual({
        kind: "valid",
        value: expected,
      });
    }

    const sparseOptions = [{ label: "A" }, undefined, { label: "C" }];
    delete sparseOptions[1];

    for (const [tool, badInput] of [
      [sleep, {}],
      [sleep, { seconds: 0 }],
      [sleep, { seconds: Number.NaN }],
      [sleep, { seconds: Number.POSITIVE_INFINITY }],
      [sleep, { seconds: 1n }],
      [ask, {}],
      [ask, { options: sparseOptions, question: "Pick" }],
      [ask, { options: [{ label: "" }, { label: "B" }], question: "Pick" }],
      [agent, { prompt: "Go", target: "unknown" }],
      [agent, { prompt: () => "Go", target: "helper" }],
    ] as const) {
      expect((await checkToolCallInput(tool, badInput, "bad")).kind).toBe("invalid");
    }
  });

  it("preserves default tools while letting provideTools override durable sleep without duplicate registration", async () => {
    let clock = 2_000;
    const scripted = createScriptedModel([
      { toolCall: { id: "sleep-override-1", input: { ms: 250 }, name: "sleep" } },
      "Override sleep settled.",
    ]);
    const core = createCoreAgent({
      harness: defineHarness({
        provideTools: {
          sleep: defineBuiltinDurableTool<{ readonly ms: number }>({
            description: "Custom durable sleep.",
            inputSchema: z.object({ ms: z.number() }),
            run: async ({ ms }, ctx) => {
              await ctx.sleep(ms);
              return { customMs: ms };
            },
          }),
        },
      }),
      model: scripted.model,
      name: "core-override-sleep",
    });

    expect(core.tools.has("ask_question")).toBe(true);
    expect(core.tools.has("sleep")).toBe(false);

    const runtime = createFencedActorRuntime({
      ...core,
      now: () => clock,
      storage: createMemoryStorage(),
    });
    const parked = await runtime.deliver("sess-override-sleep", { message: "pause" });
    expect(parked.status).toBe("parked");
    expect(parked.wakeAt).toBe(2_250);
    expect((scripted.calls[0]?.tools ?? []).map((t) => t.name).sort()).toEqual([
      "ask_question",
      "sleep",
    ]);

    clock = 2_250;
    const resumed = await runtime.wake("sess-override-sleep");
    expect(resumed?.status).toBe("idle");
    expect(resumed?.settledTurn).toEqual({ output: "Override sleep settled." });
    expect(JSON.stringify(scripted.calls[1]?.prompt)).toContain('"customMs":250');
  });
});

describe("createBareCoreAgent", () => {
  it("runs a minimal text turn without defaultEveHarness or defaultTools", async () => {
    const scripted = createScriptedModel(["Hello from bare core."]);
    const bare = createBareCoreAgent({
      instructions: "Be direct.",
      model: scripted.model,
      name: "bare-agent",
    });

    expect(hasStage(bare.harness, "call")).toBe(false);
    expect(hasStage(bare.harness, "compact")).toBe(false);
    expect(hasStage(bare.harness, "next")).toBe(false);
    expect(bare.tools.size).toBe(0);

    const { result } = await runCoreTurn(bare, "Say hello");
    expect(result.outcome).toEqual({
      kind: "settled",
      turn: { output: "Hello from bare core." },
    });
    expect(scripted.calls[0]?.tools ?? []).toEqual([]);
    expect(JSON.stringify(scripted.calls[0]?.prompt)).toContain("Be direct.");
  });

  it("auto-registers durable tools when composed with defaultToolsHarness", async () => {
    let clock = 10_000;
    const scripted = createScriptedModel([
      { toolCall: { id: "bare-sleep-1", input: { seconds: 3 }, name: "sleep" } },
      "Bare sleep finished.",
    ]);
    const bare = createBareCoreAgent({
      harness: defaultToolsHarness,
      model: scripted.model,
      name: "bare-with-default-tools",
    });
    const runtime = createFencedActorRuntime({
      ...bare,
      now: () => clock,
      storage: createMemoryStorage(),
    });

    const parked = await runtime.deliver("sess-bare-sleep", { message: "sleep 3s" });
    expect(parked.status).toBe("parked");
    expect(parked.wakeAt).toBe(13_000);
    expect((scripted.calls[0]?.tools ?? []).map((t) => t.name).sort()).toEqual([
      "ask_question",
      "sleep",
    ]);

    clock = 13_000;
    const resumed = await runtime.wake("sess-bare-sleep");
    expect(resumed?.status).toBe("idle");
    expect(resumed?.settledTurn).toEqual({ output: "Bare sleep finished." });
    expect(JSON.stringify(scripted.calls[1]?.prompt)).toContain('"waitedSeconds":3');
  });
});

describe("createBareCoreSession", () => {
  it("runs a multi-turn text and tool conversation in memory without default subsystems", async () => {
    const scripted = createScriptedModel([
      "Hi! Ready to compute.",
      { toolCall: { id: "add-1", input: { a: 19, b: 23 }, name: "add" } },
      "19 + 23 = 42.",
    ]);
    const session = createBareCoreSession({
      agent: {
        instructions: "Compute accurately.",
        model: scripted.model,
        name: "bare-calc",
        tools: {
          add: defineCoreTool({
            description: "Add two numbers.",
            execute: async ({ a, b }) => ({
              sum: a + b,
            }),
            inputSchema: z.object({ a: z.number(), b: z.number() }),
          }),
        },
      },
      sessionId: "bare-calc-1",
    });

    const first = await session.send("Hello");
    expect(first.outcome).toEqual({ kind: "settled", turn: { output: "Hi! Ready to compute." } });
    expect((scripted.calls[0]?.tools ?? []).map((t) => t.name)).toEqual(["add"]);

    const second = await session.send("Add 19 and 23");
    expect(second.outcome).toEqual({ kind: "settled", turn: { output: "19 + 23 = 42." } });
    expect(scripted.callCount()).toBe(3);
    expect(JSON.stringify(session.history())).toContain("Hi! Ready to compute.");
    expect(JSON.stringify(session.history())).toContain("42");
  });

  it("fails closed when an approval-gated tool or sessionUsage limit is used in bare mode", async () => {
    let wiped = false;
    const approvalModel = createScriptedModel([
      { toolCall: { id: "danger-1", input: {}, name: "wipe" } },
      "unreachable",
    ]);
    const approvalSession = createBareCoreSession({
      agent: {
        model: approvalModel.model,
        tools: {
          wipe: defineCoreTool({
            approval: () => "user-approval",
            description: "Dangerous wipe.",
            execute: async () => {
              wiped = true;
              return "wiped";
            },
            inputSchema: z.object({}),
          }),
        },
      },
    });
    await expect(approvalSession.send("Wipe now")).rejects.toThrow(
      /Tool "wipe" requires approval.*bare mode/,
    );
    expect(wiped).toBe(false);

    const budgetSession = createBareCoreSession({
      agent: {
        limits: { sessionUsage: ({ window }) => window.inputTokens >= 100 },
        model: createScriptedModel(["unreachable"]).model,
      },
    });
    await expect(budgetSession.send("Hello")).rejects.toThrow(/Session usage limits require HITL/);
  });
});
