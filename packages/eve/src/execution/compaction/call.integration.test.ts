import { describe, expect, it } from "vitest";

import { ContextContainer, contextStorage } from "#context/container.js";
import { SessionIdKey } from "#context/keys.js";
import { createCoreAgent, defineTool } from "#embed/core-agent.js";
import { createTestKernel } from "#testing/kernel.js";
import { foldingHandler } from "#testing/session-machine.js";
import { SessionAgentKey } from "#runtime/sessions/runtime-context-keys.js";
import {
  defineHarness,
  type Harness,
  type HarnessCompactionStrategy,
} from "#shared/harness-definition.js";
import {
  INJECTED,
  type ResponsesBody,
  fresh,
  kernelFor,
  openaiWithFetch,
  textReply,
  turn,
} from "#testing/openai-responses.js";
import { withoutInjected } from "#execution/compaction/strategies/injected.js";
import type { CompactionStrategy } from "#shared/compaction-strategy.js";
import type { EveModelMessage } from "#shared/eve-message.js";
import type { StoredHistoryMessage } from "#shared/history-message.js";

const INJECTED_KINDS = new Set([
  "memory.load",
  "context.instruction",
  "context.state",
  "context.compaction",
  "execution.retry",
]);

function withoutInjectedEve(history: readonly EveModelMessage[]): EveModelMessage[] {
  return history.filter((message, index) => {
    if (message.summary === true) return false;
    if (message.role === "user") {
      return message.kind === undefined || !INJECTED_KINDS.has(message.kind);
    }
    if (message.role !== "assistant") return true;
    const before = history[index - 1];
    return !(
      before?.role === "user" &&
      before.kind === "context.compaction" &&
      before.summary !== true
    );
  });
}

const SUMMARIZE_PUBLIC: CompactionStrategy = async (ctx) => {
  if (!ctx.requested && !ctx.overflow && ctx.tokens <= 80) return undefined;
  const { history } = ctx;
  const sendable = withoutInjected(history);
  const { text } = await ctx.call({
    messages: sendable,
    providerOptions: { openai: { store: false } },
  });
  return [
    { content: "Summary:", kind: "context.compaction", role: "user" },
    { content: text, role: "assistant" },
    ...history.slice(-1),
  ] satisfies StoredHistoryMessage[];
};

const SUMMARIZE: HarnessCompactionStrategy = async (ctx) => {
  if (!ctx.requested && !ctx.overflow && ctx.tokens <= 80) return undefined;
  const { history } = ctx;
  const sendable = withoutInjectedEve(history);
  const { text } = await ctx.call({
    messages: sendable,
    providerOptions: { openai: { store: false } },
  });
  return [
    { content: "Summary:", kind: "context.compaction", role: "user" },
    { content: text, role: "assistant" },
    ...history.slice(-1),
  ] satisfies EveModelMessage[];
};

function withHarness(
  model: ReturnType<typeof openaiWithFetch>,
  harness: Harness,
  compact: HarnessCompactionStrategy,
  compactOnly = false,
) {
  const { agent, tools, modelReference } = createCoreAgent({
    defaultTools: false,
    harness: defineHarness({ compact, use: [harness] }),
    instructions: "You help Alice.",
    model: "gpt-5",
    tools: {
      lookup: defineTool({
        description: "Find sources.",
        inputSchema: {},
        execute: async () => "Two cases.",
      }),
    },
  });
  const ctx = new ContextContainer();
  ctx.set(SessionAgentKey, agent);
  const kernel = createTestKernel({
    agent: { model: modelReference },
    ...(compactOnly && { compactOnly: true as const }),
    handleEvent: foldingHandler(),
    resolveModel: async () => model,
    tools,
  });
  return (input?: string) =>
    contextStorage.run(ctx, async () =>
      input === undefined ? (await kernel(fresh(), {})).session : turn(kernel, fresh(), input),
    );
}

describe("a strategy that calls the model with ctx.call()", () => {
  it("sends the turn's instructions without eve's injected messages, as the strategy's provider options ask", async () => {
    const bodies: ResponsesBody[] = [];
    const providers: string[] = [];

    await contextStorage.run(new ContextContainer(), () =>
      turn(
        kernelFor(SUMMARIZE_PUBLIC, openaiWithFetch(bodies), providers),
        fresh(),
        "Which sources back the claim?",
      ),
    );

    const [compacting] = bodies;
    expect(new Set(providers)).toEqual(new Set(["openai.responses"]));
    expect(compacting!.store).toBe(false);
    expect(JSON.stringify(compacting!.input[0])).toContain("You help Alice.");
    expect(compacting!.tools).toBeUndefined();
    const sent = JSON.stringify(compacting!.input);
    for (const injected of INJECTED) expect(sent).not.toContain(String(injected.content));
    expect(sent).toContain("Review Alice's contract.");
    expect(sent).toContain("I reviewed it.");
  });

  it("sends the same instructions as the turn when the compaction is manual", async () => {
    const bodies: ResponsesBody[] = [];
    const model = openaiWithFetch(bodies);

    await contextStorage.run(new ContextContainer(), () =>
      kernelFor(SUMMARIZE_PUBLIC, model, [], { compactOnly: true })(fresh(), {}),
    );
    await contextStorage.run(new ContextContainer(), () =>
      turn(kernelFor(SUMMARIZE_PUBLIC, model), fresh(), "Which sources back the claim?"),
    );

    const [manual, ofTurn] = bodies;
    expect(manual!.input[0]).toEqual(ofTurn!.input[0]);
  });

  it("rejects a second below() after a successful compaction attempt", async () => {
    const bodies: ResponsesBody[] = [];
    let repeat: PromiseSettledResult<unknown> | undefined;
    const harness = defineHarness({
      async call(_ctx, below) {
        const result = await below();
        [repeat] = await Promise.allSettled([below()]);
        return result;
      },
    });
    await withHarness(openaiWithFetch(bodies), harness, SUMMARIZE, true)();
    expect(repeat).toMatchObject({
      reason: { message: expect.stringContaining("after a successful model attempt") },
      status: "rejected",
    });
    expect(bodies).toHaveLength(1);
  });

  it("applies call middleware instructions, messages, reasoning and tool overrides to the compaction request", async () => {
    const bodies: ResponsesBody[] = [];
    const harness = defineHarness({
      call: (ctx, below) =>
        below({
          instructions: [...(ctx.request.instructions ?? []), "Keep case names."],
          maxOutputTokens: 2_000,
          messages: [
            { content: "Review this replacement prompt.", role: "user" },
            { content: "Omit duplicate citations.", role: "user" },
          ],
          reasoning: "low",
          tools: {},
        }),
    });
    const compact: HarnessCompactionStrategy = async (ctx) => {
      if (!ctx.requested) return;
      await ctx.call({ messages: withoutInjectedEve(ctx.history), tools: "turn" });
    };
    await withHarness(openaiWithFetch(bodies), harness, compact, true)();
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toMatchObject({ max_output_tokens: 2_000, reasoning: { effort: "low" } });
    expect(bodies[0]?.tools?.map(({ name }) => name) ?? []).toEqual([]);
    const prompt = JSON.stringify(bodies[0]?.input);
    expect(prompt).toContain("You help Alice.");
    expect(prompt).toContain("Keep case names.");
    expect(prompt).toContain("Review this replacement prompt.");
    expect(prompt).toContain("Omit duplicate citations.");
    expect(prompt).not.toContain("Review Alice's contract.");
  });

  it("bridges compaction ctx.call instructions ([] removes prefix), reasoning, maxOutputTokens, providerOptions, and tools:turn with one request projection", async () => {
    const bodies: ResponsesBody[] = [];
    const seenRequests: Array<{
      readonly instructions: readonly { readonly text: string }[];
      readonly purpose: string;
      readonly toolNames: readonly string[];
    }> = [];
    const harness = defineHarness({
      async request(ctx, below) {
        const req = await below();
        seenRequests.push({
          instructions: req.instructions,
          purpose: ctx.purpose,
          toolNames: Object.keys(req.tools),
        });
        return req;
      },
    });
    const compact: HarnessCompactionStrategy = async (ctx) => {
      if (!ctx.requested) return;
      const sendable = withoutInjectedEve(ctx.history);
      await ctx.call({
        instructions: [],
        maxOutputTokens: 1_024,
        messages: sendable,
        providerOptions: { openai: { user: "compact-empty-prefix" } },
        reasoning: "low",
      });
      await ctx.call({
        messages: sendable,
        tools: "turn",
      });
    };

    await withHarness(openaiWithFetch(bodies), harness, compact, true)();

    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toMatchObject({
      max_output_tokens: 1_024,
      reasoning: { effort: "low" },
      user: "compact-empty-prefix",
    });
    expect(bodies[0]?.tools).toBeUndefined();
    expect(JSON.stringify(bodies[0]?.input)).not.toContain("You help Alice.");
    expect(bodies[1]?.tools?.map(({ name }) => name)).toEqual(["lookup"]);
    expect(JSON.stringify(bodies[1]?.input[0])).toContain("You help Alice.");
    expect(seenRequests).toEqual([
      { instructions: [], purpose: "compaction", toolNames: [] },
      {
        instructions: [{ text: "You help Alice." }],
        purpose: "compaction",
        toolNames: ["lookup"],
      },
    ]);
  });

  it("refreshes downstream call layer snapshot on compaction model fallback without resolving credentials twice", async () => {
    const primaryBodies: ResponsesBody[] = [];
    const fallbackBodies: ResponsesBody[] = [];
    const primaryModel = openaiWithFetch(primaryBodies, () =>
      Response.json(
        { error: { message: "primary compaction model rejected request" } },
        { status: 400 },
      ),
    );
    const fallbackModel = openaiWithFetch(fallbackBodies, () =>
      textReply("Fallback compaction summary."),
    );
    const downstreamSeen: Array<{
      readonly modelId: string;
      readonly provider: string | undefined;
      readonly reasoning: unknown;
      readonly user: unknown;
    }> = [];
    const outerFallback = defineHarness({
      async call(ctx, below) {
        try {
          return await below();
        } catch {
          if (ctx.purpose !== "compaction") throw new Error("unexpected turn fallback");
          return await below({
            model: "openai/gpt-5-mini",
            providerOptions: { openai: { user: "fallback-tag" } },
            reasoning: "low",
          });
        }
      },
    });
    const innerObserver = defineHarness({
      async call(ctx, below) {
        if (ctx.purpose === "compaction") {
          downstreamSeen.push({
            modelId: ctx.model.id,
            provider: ctx.model.provider,
            reasoning: ctx.request.reasoning,
            user: ctx.request.providerOptions?.openai?.user,
          });
        }
        return await below();
      },
    });
    const { agent, tools, modelReference } = createCoreAgent({
      defaultTools: false,
      harness: defineHarness({
        compact: SUMMARIZE,
        use: [outerFallback, innerObserver],
      }),
      instructions: "You help Alice.",
      model: "openai/gpt-5",
    });
    const ctx = new ContextContainer();
    ctx.set(SessionIdKey, "compaction-fallback-2-layer");
    ctx.set(SessionAgentKey, agent);
    let fallbackResolutions = 0;
    const kernel = createTestKernel({
      agent: {
        model: {
          ...modelReference,
          providerOptions: { openai: { user: "primary-only-tag" } },
        },
      },
      compactOnly: true,
      handleEvent: foldingHandler(),
      resolveModel: async (reference) => {
        if (reference.id === "openai/gpt-5-mini") {
          fallbackResolutions += 1;
          return fallbackModel;
        }
        return primaryModel;
      },
      tools,
    });

    const result = await contextStorage.run(ctx, () => kernel(fresh(), {}));

    expect(fallbackResolutions).toBe(1);
    expect(primaryBodies).toHaveLength(1);
    expect(fallbackBodies).toHaveLength(1);
    expect(fallbackBodies[0]).toMatchObject({
      reasoning: { effort: "low" },
      user: "fallback-tag",
    });
    expect(downstreamSeen).toEqual([
      {
        modelId: "openai/gpt-5",
        provider: "openai.responses",
        reasoning: undefined,
        user: undefined,
      },
      {
        modelId: "openai/gpt-5-mini",
        provider: "openai.responses",
        reasoning: "low",
        user: "fallback-tag",
      },
    ]);
    expect(JSON.stringify(result.session.history)).toContain("Fallback compaction summary.");
  });
});

it("sends compacted history on overflow even when call middleware copied the original prompt", async () => {
  const bodies: ResponsesBody[] = [];
  const model = openaiWithFetch(bodies, () =>
    bodies.length === 1
      ? Response.json(
          { error: { message: "prompt is too long: 208310 tokens > 200000 maximum" } },
          { status: 400 },
        )
      : textReply("The report is complete."),
  );
  const harness = defineHarness({
    call: (ctx, below) => below({ messages: [...(ctx.request.messages ?? [])] }),
  });
  const compact: HarnessCompactionStrategy = (ctx) =>
    ctx.overflow
      ? [
          {
            content: "Keep only the relevant contract details.",
            kind: "context.compaction",
            role: "user",
          },
          ...ctx.history.slice(-1),
        ]
      : undefined;
  const session = await withHarness(model, harness, compact)("Is the report done yet?");
  expect(JSON.stringify(session.history.at(-1))).toContain("The report is complete.");
  expect(bodies).toHaveLength(2);
  expect(JSON.stringify(bodies[0]?.input)).toContain("Review Alice's contract.");
  const retried = JSON.stringify(bodies[1]?.input);
  expect(retried).toContain("Keep only the relevant contract details.");
  expect(retried).toContain("Is the report done yet?");
  expect(retried).not.toContain("Review Alice's contract.");
});

it("keeps compacted history and call middleware instruction overrides across a transient retry after proactive compaction", async () => {
  const bodies: ResponsesBody[] = [];
  const model = openaiWithFetch(bodies, () =>
    bodies.length === 1
      ? Response.json({ error: { message: "Upstream temporarily unavailable" } }, { status: 503 })
      : textReply("The report is complete."),
  );
  const harness = defineHarness({
    call: (ctx, below) =>
      below({ instructions: [...(ctx.request.instructions ?? []), "KEEP-CASE-NAMES"] }),
  });
  let compactedOnce = false;
  const compact: HarnessCompactionStrategy = (ctx) => {
    if (compactedOnce) return undefined;
    compactedOnce = true;
    return [
      { content: "CHECKPOINT-A", kind: "context.compaction", role: "user" },
      ...ctx.history.slice(-1),
    ];
  };

  const session = await withHarness(model, harness, compact)("Is the report done yet?");

  expect(JSON.stringify(session.history.at(-1))).toContain("The report is complete.");
  expect(bodies).toHaveLength(2);
  for (const body of bodies) {
    const serialized = JSON.stringify(body.input);
    expect(serialized).toContain("CHECKPOINT-A");
    expect(serialized).toContain("KEEP-CASE-NAMES");
    expect(serialized).not.toContain("Review Alice's contract.");
  }
});

describe("unified model stage with purpose: compaction", () => {
  it("routes user compact(ctx, below) ctx.call() through defineHarness({ model }) for purpose: compaction without overwriting the turn model", async () => {
    const turnBodies: ResponsesBody[] = [];
    const compactionBodies: ResponsesBody[] = [];
    const turnModel = openaiWithFetch(turnBodies, () => textReply("Turn answer."));
    const compactionModel = openaiWithFetch(compactionBodies, () =>
      textReply("Compaction harness summary."),
    );
    const seenPurposes: { readonly purpose: string; readonly turnModelId?: string }[] = [];
    const { agent, tools, modelReference } = createCoreAgent({
      defaultTools: false,
      harness: defineHarness({
        compact: SUMMARIZE,
        model: async (ctx, below) => {
          seenPurposes.push({ purpose: ctx.purpose, turnModelId: ctx.turnModel?.id });
          if (ctx.purpose === "compaction") return "anthropic/claude-haiku-4.5";
          return await below();
        },
      }),
      instructions: "You help Alice.",
      model: "openai/gpt-5",
    });
    const ctx = new ContextContainer();
    ctx.set(SessionIdKey, "send-test");
    ctx.set(SessionAgentKey, agent);
    const kernel = createTestKernel({
      agent: { model: modelReference },
      handleEvent: foldingHandler(),
      resolveModel: async (reference) =>
        reference.id === "anthropic/claude-haiku-4.5" ? compactionModel : turnModel,
      tools,
    });

    const session = await contextStorage.run(ctx, () =>
      turn(kernel, fresh(), "Which sources back the claim?"),
    );

    expect(compactionBodies).toHaveLength(1);
    expect(turnBodies).toHaveLength(1);
    expect(seenPurposes).toContainEqual({ purpose: "compaction", turnModelId: "openai/gpt-5" });
    expect(JSON.stringify(session.history)).toContain("Compaction harness summary.");
    expect(JSON.stringify(session.history.at(-1))).toContain("Turn answer.");
  });

  it("does not invoke defineHarness({ model }) for purpose: compaction on normal non-compacting turns", async () => {
    const turnBodies: ResponsesBody[] = [];
    const turnModel = openaiWithFetch(turnBodies, () => textReply("Turn answer."));
    const seenPurposes: string[] = [];
    const { agent, tools, modelReference } = createCoreAgent({
      harness: defineHarness({
        model: async (ctx, below) => {
          seenPurposes.push(ctx.purpose);
          if (ctx.purpose === "compaction") {
            throw new Error("Compaction model selector should not run below threshold.");
          }
          return await below();
        },
      }),
      instructions: "You help Alice.",
      model: "openai/gpt-5",
      modelContextWindowTokens: 200_000,
    });
    const ctx = new ContextContainer();
    ctx.set(SessionIdKey, "lazy-compaction-model");
    ctx.set(SessionAgentKey, agent);
    const kernel = createTestKernel({
      agent: { model: modelReference },
      handleEvent: foldingHandler(),
      resolveModel: async () => turnModel,
      tools,
    });

    const session = await contextStorage.run(ctx, () =>
      turn(
        kernel,
        {
          compaction: {},
          continuationToken: "http:lazy",
          history: [],
          sessionId: "lazy-compaction-model",
        },
        "Hello.",
      ),
    );

    expect(turnBodies).toHaveLength(1);
    expect(seenPurposes).not.toContain("compaction");
    expect(JSON.stringify(session.history.at(-1))).toContain("Turn answer.");
  });

  it("reuses the live turn provider when compaction model middleware adds options to below()", async () => {
    const turnBodies: ResponsesBody[] = [];
    const turnModel = openaiWithFetch(turnBodies, () => textReply("Summary from live turn model."));
    let resolvedIds = 0;
    const { agent, tools, modelReference } = createCoreAgent({
      defaultTools: false,
      harness: defineHarness({
        compact: SUMMARIZE,
        model: async (ctx, below) => {
          const base = await below();
          if (ctx.purpose === "compaction" && base !== undefined) {
            return {
              model: (typeof base === "object" && "model" in base ? base.model : base) as never,
              modelOptions: { providerOptions: { openai: { user: "compaction-tag" } } },
            };
          }
          return base;
        },
      }),
      instructions: "You help Alice.",
      model: turnModel,
    });
    const ctx = new ContextContainer();
    ctx.set(SessionIdKey, "live-compaction-options");
    ctx.set(SessionAgentKey, agent);
    const kernel = createTestKernel({
      agent: { model: modelReference },
      handleEvent: foldingHandler(),
      resolveModel: async () => {
        resolvedIds += 1;
        throw new Error("Should not re-resolve live turn model by ID.");
      },
      tools,
    });

    const session = await contextStorage.run(ctx, () =>
      turn(kernel, fresh(), "Which sources back the claim?"),
    );

    expect(resolvedIds).toBe(0);
    expect(turnBodies).toHaveLength(2);
    expect(turnBodies[0]).toMatchObject({ user: "compaction-tag" });
    expect(JSON.stringify(session.history)).toContain("Summary from live turn model.");
  });

  it("applies reasoning selected by a compaction-purpose model hook unless ctx.call overrides it", async () => {
    const turnBodies: ResponsesBody[] = [];
    const compactionBodies: ResponsesBody[] = [];
    const turnModel = openaiWithFetch(turnBodies, () => textReply("Turn answer."));
    const compactionModel = openaiWithFetch(compactionBodies, () =>
      textReply("Compaction summary with reasoning."),
    );
    const { agent, tools, modelReference } = createCoreAgent({
      defaultTools: false,
      harness: defineHarness({
        compact: SUMMARIZE,
        model: async (ctx, below) => {
          if (ctx.purpose === "compaction") {
            return { model: compactionModel, reasoning: "high" };
          }
          return below();
        },
      }),
      instructions: "You help Alice.",
      model: turnModel,
    });
    const ctx = new ContextContainer();
    ctx.set(SessionIdKey, "compaction-model-reasoning");
    ctx.set(SessionAgentKey, agent);
    const kernel = createTestKernel({
      agent: { model: modelReference },
      handleEvent: foldingHandler(),
      resolveModel: async () => turnModel,
      tools,
    });

    await contextStorage.run(ctx, () => turn(kernel, fresh(), "Summarize this."));

    expect(compactionBodies).toHaveLength(1);
    expect(compactionBodies[0]?.reasoning).toMatchObject({ effort: "high" });
  });

  it('keeps eve__reply in tools: "turn" compaction calls when outputSchema is set', async () => {
    const turnBodies: ResponsesBody[] = [];
    const turnModel = openaiWithFetch(turnBodies, () =>
      turnBodies.length === 1
        ? textReply("Compacted with reply tool.")
        : textReply("Final answer."),
    );
    const { agent, tools, modelReference } = createCoreAgent({
      defaultTools: false,
      harness: defineHarness({
        compact: async (ctx) => {
          if (ctx.history.some((m) => m.kind === "context.compaction")) return undefined;
          const result = await ctx.call({
            instructions: "turn",
            messages: ctx.history,
            tools: "turn",
          });
          return [
            { content: result.text, kind: "context.compaction", role: "user" },
            ...ctx.history.slice(-1),
          ];
        },
        provideTools: {
          lookup: defineTool({
            description: "Look up a record.",
            execute: async () => "found",
            inputSchema: {},
          }),
        },
      }),
      instructions: "You help Alice.",
      model: turnModel,
    });
    const ctx = new ContextContainer();
    ctx.set(SessionIdKey, "compaction-turn-tools-reply");
    ctx.set(SessionAgentKey, agent);
    const kernel = createTestKernel({
      agent: { model: modelReference },
      handleEvent: foldingHandler(),
      resolveModel: async () => turnModel,
      tools,
    });

    await contextStorage.run(ctx, () =>
      turn(
        kernel,
        {
          ...fresh(),
          outputSchema: {
            properties: { answer: { type: "string" } },
            required: ["answer"],
            type: "object",
          },
        },
        "Answer in JSON.",
      ),
    );

    expect(turnBodies.length).toBeGreaterThanOrEqual(2);
    const compactionToolNames = (
      (turnBodies[0]?.tools as { name?: string }[] | undefined) ?? []
    ).map((t) => t.name);
    const turnToolNames = ((turnBodies[1]?.tools as { name?: string }[] | undefined) ?? []).map(
      (t) => t.name,
    );
    expect(turnToolNames).toEqual(["lookup", "eve__reply"]);
    expect(compactionToolNames).toEqual(["lookup", "eve__reply"]);
  });
});
