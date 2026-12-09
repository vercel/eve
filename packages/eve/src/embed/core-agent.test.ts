import { describe, expect, it, vi } from "vitest";
import { z } from "#compiled/zod/index.js";

import { ContextContainer, contextStorage } from "#context/container.js";
import { SessionIdKey, SessionKey } from "#context/keys.js";
import { coreToolDefinition } from "#definitions/harness/context.js";
import { EMPTY_TOOLS, harnessStepDraft } from "#definitions/harness/stack.js";
import { createCoreAgent, defineTool as defineCoreTool } from "#embed/core-agent.js";
import { coreHost, registerCoreHost } from "#execution/core-host.js";
import { createKernel } from "#execution/kernel-host.js";
import { eventsOf } from "#harness/publication.js";
import { buildFinalOutputTool } from "#harness/final-output.js";
import { enterSessionProjection, foldPublication } from "#harness/session-machine/current.js";
import type { SessionEvent } from "#protocol/session-event.js";
import type { HarnessSession } from "#harness/types.js";
import { createScriptedModel } from "#internal/testing/scripted-model.js";
import { SessionAgentKey } from "#runtime/sessions/session-agent-key.js";
import { defineHarness, defineInternalHarness } from "#shared/harness-definition.js";
import { defineTool } from "#tools/definition.js";
import { UNSPECIFIED_INPUT_SCHEMA } from "#tools/schema.js";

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
      harness: defineInternalHarness({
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
      harness: defineInternalHarness({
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

  it("fails fast on raw JSON Schema tools and structured output without CoreHost.rawJsonSchemaValidator while allowing Zod, UNSPECIFIED_INPUT_SCHEMA, and schema-only descriptions", async () => {
    const previousValidator = coreHost().rawJsonSchemaValidator;
    registerCoreHost({ rawJsonSchemaValidator: undefined });
    try {
      expect(() =>
        createCoreAgent({
          model: "openai/gpt-5.4",
          tools: {
            raw: defineTool({
              description: "Raw JSON Schema tool.",
              execute: async () => "ok",
              inputSchema: {
                properties: { n: { type: "number" } },
                required: ["n"],
                type: "object",
              },
            }),
          },
        }),
      ).toThrow(/raw JSON Schema.*Standard Schema.*Zod 4/i);

      expect(() =>
        buildFinalOutputTool({
          properties: { answer: { type: "string" } },
          required: ["answer"],
          type: "object",
        }),
      ).toThrow(/raw JSON Schema.*Standard Schema.*Zod 4/i);

      const schemaOnly = coreToolDefinition("schema_only", {
        description: "Schema-only tool description.",
        inputSchema: { properties: { q: { type: "string" } }, type: "object" },
      } as never);
      expect(schemaOnly.name).toBe("schema_only");

      const core = createCoreAgent({
        harness: defineHarness({
          tools: {
            harness_raw: defineTool({
              description: "Harness-bound raw JSON Schema tool.",
              execute: async () => "ok",
              inputSchema: { type: "object" },
            }),
          },
        }),
        model: "openai/gpt-5.4",
        tools: {
          unspecified: defineTool({
            description: "Accepts any input.",
            execute: async (input) => input,
            inputSchema: UNSPECIFIED_INPUT_SCHEMA,
          }),
          zod_tool: defineTool({
            description: "Zod tool.",
            execute: async ({ x }) => x + 1,
            inputSchema: z.object({ x: z.number() }),
          }),
        },
      });
      expect(core.tools.has("unspecified")).toBe(true);
      expect(core.tools.has("zod_tool")).toBe(true);

      const ctx = new ContextContainer();
      ctx.set(SessionIdKey, "core-raw-harness");
      ctx.setVirtualContext(SessionKey, {
        auth: { current: null, initiator: null },
        sessionId: "core-raw-harness",
      } as never);
      enterSessionProjection(ctx, undefined);
      const stack = await core.agent.harness();
      const draft = harnessStepDraft(stack, {
        container: ctx,
        mode: "read",
        where: {
          history: [],
          step: {
            agentTools: new Map(),
            endsTurn: false,
            finalReplyOnly: false,
            session: { rootSessionId: "core-raw-harness" },
          },
        },
      });
      await expect(draft.tools()).rejects.toThrow(/raw JSON Schema.*Standard Schema.*Zod 4/i);
      expect(EMPTY_TOOLS.entries.size).toBe(0);
    } finally {
      registerCoreHost({ rawJsonSchemaValidator: previousValidator });
    }
  });
});
