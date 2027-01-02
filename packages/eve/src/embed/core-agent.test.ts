import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { buildDirectoryHarness } from "#execution/catalog/floor-layer.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import { SessionIdKey, SessionKey } from "#context/keys.js";
import { structuredReplyTool } from "#definitions/harness/context.js";
import { hasStage, stackOf } from "#definitions/harness/stack.js";
import { assembleCoreAgent, createBareCoreAgent } from "#embed/bare-core-agent.js";
import { createCoreAgent, defineTool as defineCoreTool } from "#embed/core-agent.js";
import { createCoreSession, memory } from "#embed/core-session.js";
import { DEFAULT_CORE_TOOLS } from "#tools/core-default-tools.js";
import { HitlHandlersRequiredError } from "#execution/core/hitl-error.js";
import { createKernel } from "#execution/core/kernel-host.js";
import { registrationOf } from "#execution/core/tool-registration.js";
import { createStructuredOutputHarness } from "#execution/core/structured-output-harness.js";
import { checkToolCallInput } from "#execution/tool-port/tool-call-io.js";
import { eventsOf } from "#harness/publication.js";
import { foldPublication } from "#harness/session-machine/current.js";
import { defineResumableTool } from "#hosts/fenced/durable-tools.js";
import { createFencedActorRuntime } from "#hosts/fenced/fenced-actor.js";
import { createMemoryStorage } from "#hosts/fenced/storage.js";
import { CALL_TOOL_NAME } from "#protocol/catalog-tools.js";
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
        selectTools: async (_ctx, below) => {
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

  it("keeps deferred tools hidden by default, allows promoting them via visibility, and supports opt-in toolCatalogHarness while keeping approval preLayers on extends: false", async () => {
    const hiddenScripted = createScriptedModel(["No direct tools needed."]);
    const hiddenCore = createCoreAgent({
      defaultTools: false,
      model: hiddenScripted.model,
      tools: {
        deferred_check: defineTool({
          deferred: true,
          description: "Run a direct check.",
          execute: async () => "ok",
          inputSchema: UNSPECIFIED_INPUT_SCHEMA,
        }),
      },
    });
    const hiddenTurn = await runCoreTurn(hiddenCore, "Run check.");
    expect(hiddenTurn.result.outcome).toEqual({
      kind: "settled",
      turn: { output: "No direct tools needed." },
    });
    expect((hiddenScripted.calls[0]?.tools ?? []).map((tool) => tool.name)).toEqual([]);

    const promotedScripted = createScriptedModel([
      { toolCall: { id: "c0", input: {}, name: "deferred_check" } },
      "Checked directly after promotion.",
    ]);
    const promotedCore = createCoreAgent({
      defaultTools: false,
      harness: defineHarness({
        async selectTools(_ctx, below) {
          const lower = await below();
          return Object.fromEntries(
            Object.entries(lower).map(([k, t]) => [k, { ...t, visibility: "direct" as const }]),
          );
        },
      }),
      model: promotedScripted.model,
      tools: {
        deferred_check: defineTool({
          deferred: true,
          description: "Run a direct check.",
          execute: async () => "ok",
          inputSchema: UNSPECIFIED_INPUT_SCHEMA,
        }),
      },
    });
    const promotedTurn = await runCoreTurn(promotedCore, "Run check.");
    expect(promotedTurn.result.outcome).toEqual({
      kind: "settled",
      turn: { output: "Checked directly after promotion." },
    });
    expect((promotedScripted.calls[0]?.tools ?? []).map((tool) => tool.name)).toEqual([
      "deferred_check",
    ]);

    const approvalLayer = { id: "inline-agent-approval", label: "approval" };
    const optedInCatalog = createCoreAgent({
      defaultTools: false,
      harness: buildDirectoryHarness(),
      model: createScriptedModel(["ok"]).model,
      preLayers: [approvalLayer],
    });
    const optedInLayerIds = optedInCatalog.harness.layers.map(({ id }) => id);
    expect(optedInLayerIds).toContain("inline-agent-approval");
    expect(hasStage(optedInCatalog.harness, "tools")).toBe(true);
    expect(hasStage(optedInCatalog.harness, "request")).toBe(true);

    const standaloneScripted = createScriptedModel(["Standalone ok."]);
    const standaloneCore = createCoreAgent({
      defaultTools: false,
      harness: false,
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
      turn: { output: "Standalone ok." },
    });
    expect((standaloneScripted.calls[0]?.tools ?? []).map((tool) => tool.name)).toEqual([]);
  });

  it("advertises closed built-in schemas, strips unknown keys, and fails closed on invalid inputs", async () => {
    const core = createCoreAgent({
      model: createScriptedModel(["ok"]).model,
      subagents: { helper: { description: "Help" } },
      tools: DEFAULT_CORE_TOOLS,
    });
    const sleep = core.tools.get("sleep")!;
    const ask = core.tools.get("ask_question")!;
    const helper = core.tools.get("helper")!;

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
            { description: "First", extra: "drop", label: "A" },
            { description: "Second", label: "B" },
          ],
          question: "Pick",
        },
        {
          options: [
            { description: "First", label: "A" },
            { description: "Second", label: "B" },
          ],
          question: "Pick",
        },
      ],
      [helper, { extra: true, prompt: "Go" }, { prompt: "Go" }],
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
      [helper, { prompt: () => "Go" }],
      [helper, { background: "yes", prompt: "Go" }],
    ] as const) {
      expect((await checkToolCallInput(tool, badInput, "bad")).kind).toBe("invalid");
    }
  });

  it("preserves default tools while letting tools override durable sleep without duplicate registration", async () => {
    let clock = 2_000;
    const scripted = createScriptedModel([
      { toolCall: { id: "sleep-override-1", input: { ms: 250 }, name: "sleep" } },
      "Override sleep settled.",
    ]);
    const core = createCoreAgent({
      harness: defineHarness({
        tools: {
          sleep: defineResumableTool<{ readonly ms: number }, { readonly ms: number }>({
            description: "Custom durable sleep.",
            inputSchema: z.object({ ms: z.number() }),
            onSteer: "keep",
            resume: ({ ms }) => ({ done: { customMs: ms } }),
            start: ({ ms }, ctx) => ({ state: { ms }, wait: { wakeAt: ctx.now() + ms } }),
          }),
        },
      }),
      model: scripted.model,
      name: "core-override-sleep",
      tools: { ask_question: DEFAULT_CORE_TOOLS.ask_question },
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
    expect(hasStage(bare.harness, "steerWork")).toBe(false);
    expect(bare.tools.size).toBe(0);

    const { result } = await runCoreTurn(bare, "Say hello");
    expect(result.outcome).toEqual({
      kind: "settled",
      turn: { output: "Hello from bare core." },
    });
    expect(scripted.calls[0]?.tools ?? []).toEqual([]);
    expect(JSON.stringify(scripted.calls[0]?.prompt)).toContain("Be direct.");
  });

  it("auto-registers durable tools when composed with a tools harness", async () => {
    let clock = 10_000;
    const scripted = createScriptedModel([
      { toolCall: { id: "bare-sleep-1", input: { seconds: 3 }, name: "sleep" } },
      "Bare sleep finished.",
    ]);
    const bare = createBareCoreAgent({
      harness: defineHarness({ tools: DEFAULT_CORE_TOOLS }),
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

  it("runs a full tool-calling turn cleanly with no HITL handlers wired", async () => {
    let lookups = 0;
    const scripted = createScriptedModel([
      { toolCall: { id: "bare-tool-1", input: { key: "status" }, name: "lookup" } },
      "Status is green.",
    ]);
    const bare = createBareCoreAgent({
      model: scripted.model,
      name: "bare-tool-agent",
      tools: {
        lookup: defineCoreTool({
          description: "Read a value.",
          execute: async ({ key }) => {
            lookups += 1;
            return { key, value: "green" };
          },
          inputSchema: z.object({ key: z.string() }),
        }),
      },
    });

    expect(bare.harness.hitl).toBeUndefined();
    const runtime = createFencedActorRuntime({
      ...bare,
      storage: createMemoryStorage(),
    });
    const delivered = await runtime.deliver("sess-bare-tool", { message: "Check status" });
    expect(delivered.status).toBe("idle");
    expect(delivered.settledTurn).toEqual({ output: "Status is green." });
    expect(lookups).toBe(1);
    expect(JSON.stringify(scripted.calls[1]?.prompt)).toContain('"value":"green"');
  });

  it("fails closed when approval tools, answers, or authorization callbacks reach a bare runtime without HITL handlers", async () => {
    expect(() =>
      createBareCoreAgent({
        model: createScriptedModel(["ok"]).model,
        tools: {
          deploy: defineCoreTool({
            approval: () => "user-approval",
            description: "Deploy.",
            execute: () => "deployed",
            inputSchema: z.object({}),
          }),
        },
      }),
    ).toThrow(HitlHandlersRequiredError);

    let dynamicRuns = 0;
    const dynamicBare = createBareCoreAgent({
      harness: defineHarness({
        tools: {
          deploy: defineCoreTool({
            approval: () => "user-approval",
            description: "Deploy.",
            execute: () => {
              dynamicRuns += 1;
              return "deployed";
            },
            inputSchema: z.object({}),
          }),
        },
      }),
      model: createScriptedModel([{ toolCall: { id: "dyn-approve-1", input: {}, name: "deploy" } }])
        .model,
      name: "bare-dynamic-approval",
    });
    const dynamicRuntime = createFencedActorRuntime({
      ...dynamicBare,
      storage: createMemoryStorage(),
    });
    await expect(
      dynamicRuntime.deliver("sess-bare-dynamic-approval", { message: "Deploy now" }),
    ).rejects.toThrow(HitlHandlersRequiredError);
    expect(dynamicRuns).toBe(0);

    const bare = createBareCoreAgent({
      model: createScriptedModel(["ok"]).model,
      name: "bare-fail-closed",
    });
    const runtime = createFencedActorRuntime({
      ...bare,
      storage: createMemoryStorage(),
    });
    await expect(
      runtime.deliver("sess-bare-answer", {
        answers: [
          {
            deliveryId: "d-bare-ans",
            interactionId: "req-1",
            optionId: "approve",
            responseId: "r-bare-ans",
          },
        ],
        deliveries: [{ deliveryId: "d-bare-ans", parts: [] }],
      }),
    ).rejects.toThrow(HitlHandlersRequiredError);

    await expect(
      runtime.deliver("sess-bare-auth", {
        authorizationCallbacks: [
          {
            attemptId: "att-1",
            callback: { method: "GET", params: {} },
            connectionName: "linear",
          },
        ],
      }),
    ).rejects.toThrow(HitlHandlersRequiredError);
  });

  it("wires full HITL handlers automatically on createCoreAgent and createCoreSession for approvals and stale responses", async () => {
    let deployRuns = 0;
    const scripted = createScriptedModel([
      { toolCall: { id: "core-approve-1", input: { target: "prod" }, name: "deploy" } },
      "Deployed to prod.",
      "Received your follow-up.",
    ]);
    const agentInput = {
      model: scripted.model,
      modelContextWindowTokens: 128_000,
      name: "core-hitl-default",
      tools: {
        deploy: defineCoreTool({
          approval: () => "user-approval",
          description: "Deploy target.",
          execute: async ({ target }) => {
            deployRuns += 1;
            return { deployed: target };
          },
          inputSchema: z.object({ target: z.string() }),
        }),
      },
    };
    const core = createCoreAgent(agentInput);
    expect(core.harness.hitl).toBeDefined();

    const session = createCoreSession({
      agent: agentInput,
      storage: memory(),
    });
    const parked = await session.send("Deploy prod");
    expect(parked.status).toBe("parked");
    expect(deployRuns).toBe(0);
    const [pending] = await session.pending();
    expect(pending?.request.kind).toBe("approval");

    const settled = await session.answer(pending!.interactionId, { optionId: "approve" });
    expect(settled.status).toBe("idle");
    expect(settled.settledTurn).toEqual({ output: "Deployed to prod." });
    expect(deployRuns).toBe(1);

    const stale = await session.answer(pending!.interactionId, {
      optionId: "approve",
      text: "actually wait",
    });
    expect(stale.status).toBe("idle");
  });
});

describe("createStructuredOutputHarness", () => {
  const schema = {
    additionalProperties: false,
    properties: {
      answer: { type: "string" },
      count: { type: "number" },
    },
    required: ["answer", "count"],
    type: "object",
  } as const;

  it("settles structured output via tools + next, self-corrects invalid input, retries prose, and fails on exhaustion", async () => {
    const scripted = createScriptedModel([
      "Plain prose first.",
      { toolCall: { id: "bad-1", input: { answer: 42, count: "nope" }, name: "structured_reply" } },
      { toolCall: { id: "good-1", input: { answer: "done", count: 3 }, name: "structured_reply" } },
    ]);
    const session = createCoreSession({
      agent: {
        harness: createStructuredOutputHarness(schema),
        model: scripted.model,
        name: "structured-trial",
      },
      storage: memory(),
    });
    const settled = await session.send("Give structured answer");
    expect(settled.status).toBe("idle");
    expect(settled.settledTurn?.output).toEqual({ answer: "done", count: 3 });
    expect(scripted.callCount()).toBe(3);

    const stubborn = createScriptedModel(["prose 1", "prose 2", "prose 3"]);
    const failing = createCoreSession({
      agent: {
        harness: createStructuredOutputHarness(schema),
        model: stubborn.model,
        name: "structured-fail",
      },
      storage: memory(),
    });
    const failed = await failing.send("Refuse to call tool");
    expect(failed.status).toBe("idle");
    expect(failed.settledTurn?.isError).toBe(true);
    expect(stubborn.callCount()).toBe(3);
  });

  it.each([
    [
      "invalid type with enum",
      {
        properties: {
          channel: { enum: ["a", "b"], type: "str" },
          openTasks: { items: { type: "string" }, type: "array" },
        },
        required: ["channel", "openTasks"],
        type: "object",
      },
      "unsupported type",
    ],
    [
      "non-array required",
      {
        properties: {
          channel: { required: true, type: "string" },
          openTasks: { items: { type: "string" }, type: "array" },
        },
        type: "object",
      },
      "invalid required",
    ],
    [
      "dangling #/$defs/Channel reference",
      {
        properties: {
          channel: { $ref: "#/$defs/Channel" },
          openTasks: { items: { type: "string" }, type: "array" },
        },
        type: "object",
      },
      "unresolvable $ref",
    ],
    [
      "subschema with $id referencing root-only #/$defs/Channel",
      {
        $defs: { Channel: { type: "string" } },
        properties: {
          channel: { $id: "https://example.com/channel", $ref: "#/$defs/Channel" },
          openTasks: { items: { type: "string" }, type: "array" },
        },
        type: "object",
      },
      "unresolvable $ref",
    ],
    [
      "invalid regex syntax",
      {
        properties: {
          channel: { pattern: "(?i)abc", type: "string" },
          openTasks: { items: { type: "string" }, type: "array" },
        },
        type: "object",
      },
      "invalid pattern",
    ],
  ])(
    "fails closed on malformed outputSchema (%s) instead of accepting wrong types",
    async (_label, badSchema, expectedReason) => {
      const badPayload = { channel: false, openTasks: "not an array" };
      const tool = structuredReplyTool(badSchema);
      const checked = await (
        tool.inputSchema as { "~standard": { validate: (v: unknown) => unknown } }
      )["~standard"].validate(badPayload);
      expect(checked).toEqual({ issues: [{ message: expectedReason }] });

      const scripted = createScriptedModel([
        ...Array.from({ length: 12 }, (_, index) => ({
          toolCall: {
            id: `bad-${String(index + 1)}`,
            input: badPayload,
            name: "structured_reply",
          },
        })),
        "Cannot satisfy schema.",
        "Still cannot satisfy schema.",
        "Giving up.",
      ]);
      const session = createCoreSession({
        agent: {
          harness: createStructuredOutputHarness(badSchema),
          model: scripted.model,
          name: "structured-fail-closed",
        },
        storage: memory(),
      });
      const settled = await session.send("Return sitrep");
      expect(settled.status).toBe("idle");
      expect(settled.settledTurn?.isError).toBe(true);
      expect(settled.settledTurn?.output).not.toEqual(badPayload);
      expect(scripted.callCount()).toBe(0);
      session.close();
    },
  );

  it("stops immediately without looping on per-turn malformed outputSchema via eve__reply", async () => {
    const badSchema = {
      properties: {
        channel: { enum: ["a", "b"], type: "str" },
        openTasks: { items: { type: "string" }, type: "array" },
      },
      required: ["channel", "openTasks"],
      type: "object",
    };
    const scripted = createScriptedModel([
      ...Array.from({ length: 12 }, (_, index) => ({
        toolCall: {
          id: `reply-${String(index + 1)}`,
          input: { channel: "a", openTasks: [] },
          name: "eve__reply",
        },
      })),
      "Cannot satisfy schema.",
    ]);
    const session = createCoreSession({
      agent: {
        model: scripted.model,
        name: "per-turn-fail-closed",
      },
      storage: memory(),
    });
    const settled = await session.runtime.deliver(session.sessionId, {
      message: "Return sitrep",
      outputSchema: badSchema,
    });
    expect(settled.status).toBe("idle");
    expect(settled.settledTurn?.isError).toBe(true);
    expect(settled.settledTurn?.output).not.toEqual({ channel: "a", openTasks: [] });
    expect(scripted.callCount()).toBe(0);
    session.close();
  });

  it("preserves valid if/then conditional and $anchor structured reply schemas", async () => {
    const conditionalSchema = {
      if: { properties: { status: { const: "archived" } }, required: ["status"] },
      properties: {
        openTasks: { items: { type: "string" }, type: "array" },
        status: { enum: ["active", "archived"], type: "string" },
      },
      required: ["status", "openTasks"],
      // eslint-disable-next-line unicorn/no-thenable -- JSON Schema keyword
      then: { properties: { openTasks: { maxItems: 0 } } },
      type: "object",
    };
    const conditionalModel = createScriptedModel([
      {
        toolCall: {
          id: "cond-bad",
          input: { openTasks: ["t1"], status: "archived" },
          name: "structured_reply",
        },
      },
      {
        toolCall: {
          id: "cond-good",
          input: { openTasks: [], status: "archived" },
          name: "structured_reply",
        },
      },
    ]);
    const conditionalSession = createCoreSession({
      agent: {
        harness: createStructuredOutputHarness(conditionalSchema),
        model: conditionalModel.model,
        name: "structured-conditional",
      },
      storage: memory(),
    });
    const conditionalSettled = await conditionalSession.send("Archive sitrep");
    expect(conditionalSettled.status).toBe("idle");
    expect(conditionalSettled.settledTurn?.isError).not.toBe(true);
    expect(conditionalSettled.settledTurn?.output).toEqual({ openTasks: [], status: "archived" });
    expect(conditionalModel.callCount()).toBe(2);
    conditionalSession.close();

    const anchorSchema = {
      $defs: {
        Channel: { $anchor: "channel", type: "string" },
      },
      properties: {
        channel: { $ref: "#channel" },
        openTasks: { items: { type: "string" }, type: "array" },
      },
      required: ["channel", "openTasks"],
      type: "object",
    };
    const anchorModel = createScriptedModel([
      {
        toolCall: {
          id: "anchor-bad",
          input: { channel: false, openTasks: [] },
          name: "structured_reply",
        },
      },
      {
        toolCall: {
          id: "anchor-good",
          input: { channel: "rconti/eve/journal", openTasks: ["t1"] },
          name: "structured_reply",
        },
      },
    ]);
    const anchorSession = createCoreSession({
      agent: {
        harness: createStructuredOutputHarness(anchorSchema),
        model: anchorModel.model,
        name: "structured-anchor",
      },
      storage: memory(),
    });
    const anchorSettled = await anchorSession.send("Channel sitrep");
    expect(anchorSettled.status).toBe("idle");
    expect(anchorSettled.settledTurn?.isError).not.toBe(true);
    expect(anchorSettled.settledTurn?.output).toEqual({
      channel: "rconti/eve/journal",
      openTasks: ["t1"],
    });
    expect(anchorModel.callCount()).toBe(2);
    anchorSession.close();

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const backreferenceSchema = {
        properties: {
          openTasks: { items: { type: "string" }, type: "array" },
          token: { pattern: "^(a)\\1$", type: "string" },
        },
        required: ["openTasks", "token"],
        type: "object",
      };
      const backreferenceModel = createScriptedModel([
        {
          toolCall: {
            id: "backref-bad-sibling",
            input: { openTasks: "not an array", token: "aa" },
            name: "structured_reply",
          },
        },
        {
          toolCall: {
            id: "backref-good",
            input: { openTasks: ["t1"], token: "aa" },
            name: "structured_reply",
          },
        },
      ]);
      const backreferenceSession = createCoreSession({
        agent: {
          harness: createStructuredOutputHarness(backreferenceSchema),
          model: backreferenceModel.model,
          name: "structured-backreference",
        },
        storage: memory(),
      });
      const backreferenceSettled = await backreferenceSession.send("Backreference sitrep");
      expect(backreferenceSettled.status).toBe("idle");
      expect(backreferenceSettled.settledTurn?.isError).not.toBe(true);
      expect(backreferenceSettled.settledTurn?.output).toEqual({
        openTasks: ["t1"],
        token: "aa",
      });
      expect(backreferenceModel.callCount()).toBe(2);
      expect(warn).toHaveBeenCalledOnce();
      backreferenceSession.close();
    } finally {
      warn.mockRestore();
    }
  });

  it("enforces agent-wide denial and human approval with toolCatalogHarness for direct and deferred tools", async () => {
    let directRuns = 0;
    let deferredRuns = 0;
    const tools = {
      direct_op: defineTool({
        description: "Direct tool.",
        execute: () => {
          directRuns += 1;
          return { ok: true };
        },
        inputSchema: z.object({}),
      }),
      hidden_op: defineTool({
        deferred: true,
        description: "Deferred tool.",
        execute: () => {
          deferredRuns += 1;
          return { ok: true };
        },
        inputSchema: z.object({}),
      }),
    };

    const denyModel = createScriptedModel([
      { toolCall: { id: "d-1", input: {}, name: "direct_op" } },
      { toolCall: { id: "d-2", input: { input: {}, name: "hidden_op" }, name: CALL_TOOL_NAME } },
      "Blocked both.",
    ]);
    const denySession = createCoreSession({
      agent: {
        approval: () => ({ reason: "blocked by policy", type: "denied" }),
        harness: buildDirectoryHarness(),
        model: denyModel.model,
        name: "catalog-deny",
        tools,
      },
      storage: memory(),
    });
    const denied = await denySession.send("Run both");
    expect(denied.status).toBe("idle");
    expect(directRuns).toBe(0);
    expect(deferredRuns).toBe(0);
    denySession.close();

    const askModel = createScriptedModel([
      { toolCall: { id: "a-1", input: { input: {}, name: "hidden_op" }, name: CALL_TOOL_NAME } },
      "Approved deferred.",
    ]);
    const askSession = createCoreSession({
      agent: {
        approval: () => "user-approval",
        harness: buildDirectoryHarness(),
        model: askModel.model,
        name: "catalog-ask",
        tools,
      },
      storage: memory(),
    });
    const parked = await askSession.send("Run deferred");
    expect(parked.status).toBe("parked");
    expect(deferredRuns).toBe(0);
    askSession.close();
  });
});

describe("agent-level Approval configuration", () => {
  it("composes agent-level Approval prompt as fallback when a tool lacks its own prompt and preserves tool-level prompt", async () => {
    const scripted = createScriptedModel([
      { toolCall: { id: "call-1", input: { target: "prod" }, name: "deploy" } },
      { toolCall: { id: "call-2", input: { target: "prod" }, name: "custom_deploy" } },
      "All deployed.",
    ]);
    const session = createCoreSession({
      agent: {
        approval: {
          prompt: ({ input, toolName }) =>
            `Agent gate for ${toolName}(${String((input as { target?: string }).target)})`,
          request: () => "user-approval",
        },
        defaultTools: false,
        model: scripted.model,
        name: "approval-fallback",
        tools: {
          custom_deploy: defineTool({
            approval: {
              prompt: ({ input }) => `Tool-specific prompt for ${input.target}`,
              request: () => "approved",
            },
            description: "Deploy with custom prompt.",
            execute: () => ({ ok: true }),
            inputSchema: z.object({ target: z.string() }),
          }),
          deploy: defineTool({
            description: "Deploy without tool prompt.",
            execute: () => ({ ok: true }),
            inputSchema: z.object({ target: z.string() }),
          }),
        },
      },
      storage: memory(),
    });
    try {
      const parked1 = await session.send("Deploy prod");
      expect(parked1.status).toBe("parked");
      const [ask1] = await session.pending();
      expect(ask1?.request.prompt).toBe("Agent gate for deploy(prod)");

      const parked2 = await session.answer(ask1!.interactionId, { optionId: "approve" });
      expect(parked2.status).toBe("parked");
      const [ask2] = await session.pending();
      expect(ask2?.request.prompt).toBe("Tool-specific prompt for prod");

      const done = await session.answer(ask2!.interactionId, { optionId: "approve" });
      expect(done.status).toBe("idle");
      expect(done.settledTurn?.output).toBe("All deployed.");
    } finally {
      session.close();
    }
  });

  it("populates plain registration field on HarnessToolDefinition so struct spreads preserve it", () => {
    const durable = defineResumableTool({
      description: "Wait briefly.",
      inputSchema: z.object({}),
      resume: () => ({ done: "ok" }),
      start: () => ({ done: "ok" }),
    });
    const core = createCoreAgent({
      defaultTools: false,
      model: "openai/gpt-5.4",
      tools: { wait_brief: durable },
    });
    const def = core.tools.get("wait_brief");
    expect(def?.registration?.kind).toBe("durable");
    const { ...spread } = def!;
    expect(registrationOf(spread)?.kind).toBe("durable");
  });

  it("folds defaults.extraBaseLayers definitions into activeStages", () => {
    const extra = defineHarness({
      on: { "turn.settled": () => {} },
      tools: {
        extra_ping: defineTool({
          description: "Ping.",
          execute: () => "pong",
          inputSchema: UNSPECIFIED_INPUT_SCHEMA,
        }),
      },
      request: (_ctx, below) => below(),
    });
    const core = createCoreAgent({
      defaultTools: true,
      harness: false,
      model: "openai/gpt-5.4",
    });
    expect(hasStage(core.harness, "tools")).toBe(false);

    const custom = assembleCoreAgent(
      { model: "openai/gpt-5.4" },
      { extraBaseLayers: stackOf([{ harness: extra, label: "extra" }]).layers },
    );
    expect(hasStage(custom.harness, "tools")).toBe(true);
    expect(hasStage(custom.harness, "request")).toBe(true);
    expect(hasStage(custom.harness, "on")).toBe(true);
  });
});
