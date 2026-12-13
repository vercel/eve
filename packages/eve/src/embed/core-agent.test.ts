import { describe, expect, it, vi } from "vitest";
import { z } from "#compiled/zod/index.js";

import { ContextContainer, contextStorage } from "#context/container.js";
import { SessionIdKey, SessionKey } from "#context/keys.js";
import { createCoreAgent, defineTool as defineCoreTool } from "#embed/core-agent.js";
import { createKernel } from "#execution/core/kernel-host.js";
import { checkToolCallInput } from "#execution/tool-port/tool-call-io.js";
import { eventsOf } from "#harness/publication.js";
import { foldPublication } from "#harness/session-machine/current.js";
import type { SessionEvent } from "#protocol/session-event.js";
import type { HarnessSession } from "#harness/types.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { SessionAgentKey } from "#runtime/sessions/session-agent-key.js";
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
  ctx.set(SessionAgentKey, core.agent);
  const step = createKernel({
    ctx,
    handleEvent: async (publication) => {
      events.push(...eventsOf(publication));
      foldPublication(ctx, publication);
    },
    hostPorts: {},
    resolveModel: core.resolveModel,
    tools: core.tools,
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
    const defaultLayerIds = (await defaultWithCatalog.agent.harness()).layers.map(({ id }) => id);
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
    const standaloneLayerIds = (await standaloneCore.agent.harness()).layers.map(({ id }) => id);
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
});
