import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";

import { ContextContainer, contextStorage } from "#context/container.js";
import { SessionIdKey } from "#context/keys.js";
import { createCoreAgent, defineTool } from "#embed/core-agent.js";
import { withoutInjected } from "#execution/compaction/strategies/injected.js";
import { attachClientContext } from "#shared/client-context.js";
import type { EveModelMessage } from "#shared/eve-message.js";
import {
  defineHarness,
  type Harness,
  type HarnessCompactionStrategy,
} from "#shared/harness-definition.js";
import { createBareStepRunner } from "#testing/bare-core-session.js";
import {
  INJECTED,
  type ResponsesBody,
  fresh,
  kernelFor,
  openaiWithFetch,
  textReply,
  turn,
} from "#testing/openai-responses.js";
import { textStreamResult } from "#testing/scripted-model.js";
import { foldingHandler } from "#testing/session-machine.js";

const SUMMARIZE: HarnessCompactionStrategy = async (ctx) => {
  if (!ctx.requested && !ctx.overflow && ctx.tokens <= 80) return undefined;
  const history = await ctx.getHistory();
  const { text } = await ctx.call({
    messages: withoutInjected(history),
    providerOptions: { openai: { store: false } },
  });
  return [
    { content: "Summary:", kind: "context.compaction", role: "user" },
    { content: text, role: "assistant" },
    ...history.slice(-1),
  ] satisfies EveModelMessage[];
};
const SUMMARIZE_PUBLIC = SUMMARIZE;
const withoutInjectedEve = withoutInjected;

const runInContext = <T>(fn: () => Promise<T>, sessionId?: string) => {
  const ctx = new ContextContainer();
  if (sessionId !== undefined) ctx.set(SessionIdKey, sessionId);
  return contextStorage.run(ctx, fn);
};

function withHarness(
  model: ReturnType<typeof openaiWithFetch>,
  harness: Harness,
  compact: HarnessCompactionStrategy,
  compactOnly = false,
) {
  const {
    harness: stack,
    tools,
    modelReference,
  } = createCoreAgent({
    defaultTools: false,
    harness: defineHarness({ compact, use: [harness] }),
    instructions: "You help Alice.",
    model: "gpt-5",
    tools: {
      lookup: defineTool({
        description: "Find sources.",
        execute: async () => "Two cases.",
        inputSchema: {},
      }),
    },
  });
  const kernel = createBareStepRunner({
    agent: { model: modelReference },
    ...(compactOnly && { compactOnly: true as const }),
    handleEvent: foldingHandler(),
    harness: stack,
    resolveModel: async () => model,
    tools,
  });
  return (input?: string) =>
    runInContext(async () =>
      input === undefined ? (await kernel(fresh(), {})).session : turn(kernel, fresh(), input),
    );
}

function runCoreHarness(options: {
  readonly agent: Parameters<typeof createCoreAgent>[0];
  readonly compactOnly?: boolean;
  readonly input?: string;
  readonly modelReferenceOverrides?: Partial<ReturnType<typeof createCoreAgent>["modelReference"]>;
  readonly resolveModel: NonNullable<Parameters<typeof createBareStepRunner>[0]["resolveModel"]>;
  readonly session?: ReturnType<typeof fresh>;
  readonly sessionId: string;
}) {
  const { harness, tools, modelReference } = createCoreAgent(options.agent);
  const kernel = createBareStepRunner({
    agent: { model: { ...modelReference, ...options.modelReferenceOverrides } },
    ...(options.compactOnly === true && { compactOnly: true as const }),
    handleEvent: foldingHandler(),
    harness,
    resolveModel: options.resolveModel,
    tools,
  });
  const session = options.session ?? fresh();
  return runInContext(
    async () =>
      options.input === undefined
        ? (await kernel(session, {})).session
        : turn(kernel, session, options.input),
    options.sessionId,
  );
}

describe("a strategy that calls the model with ctx.call()", () => {
  it("sends the turn's instructions without eve's injected messages, as the strategy's provider options ask", async () => {
    const bodies: ResponsesBody[] = [];
    const providers: string[] = [];

    await runInContext(() =>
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

    await runInContext(() =>
      kernelFor(SUMMARIZE_PUBLIC, model, [], { compactOnly: true })(fresh(), {}),
    );
    await runInContext(() =>
      turn(kernelFor(SUMMARIZE_PUBLIC, model), fresh(), "Which sources back the claim?"),
    );

    expect(bodies[0]!.input[0]).toEqual(bodies[1]!.input[0]);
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
      await ctx.call({ messages: withoutInjectedEve(await ctx.getHistory()), tools: "turn" });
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
      const sendable = withoutInjectedEve(await ctx.getHistory());
      await ctx.call({
        instructions: [],
        maxOutputTokens: 1_024,
        messages: sendable,
        providerOptions: { openai: { user: "compact-empty-prefix" } },
        reasoning: "low",
      });
      await ctx.call({ messages: sendable, tools: "turn" });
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
      { instructions: [{ text: "You help Alice." }], purpose: "compaction", toolNames: ["lookup"] },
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
    let fallbackResolutions = 0;

    const session = await runCoreHarness({
      agent: {
        defaultTools: false,
        harness: defineHarness({ compact: SUMMARIZE, use: [outerFallback, innerObserver] }),
        instructions: "You help Alice.",
        model: "openai/gpt-5",
      },
      compactOnly: true,
      modelReferenceOverrides: { providerOptions: { openai: { user: "primary-only-tag" } } },
      resolveModel: async (reference) => {
        if (reference.id === "openai/gpt-5-mini") {
          fallbackResolutions += 1;
          return fallbackModel;
        }
        return primaryModel;
      },
      sessionId: "compaction-fallback-2-layer",
    });

    expect(fallbackResolutions).toBe(1);
    expect(primaryBodies).toHaveLength(1);
    expect(fallbackBodies).toHaveLength(1);
    expect(fallbackBodies[0]).toMatchObject({ reasoning: { effort: "low" }, user: "fallback-tag" });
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
    expect(JSON.stringify(session.history)).toContain("Fallback compaction summary.");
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
  const compact: HarnessCompactionStrategy = async (ctx) =>
    ctx.overflow
      ? [
          {
            content: "Keep only the relevant contract details.",
            kind: "context.compaction",
            role: "user",
          },
          ...(await ctx.getHistory()).slice(-1),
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
  const compact: HarnessCompactionStrategy = async (ctx) => {
    if (compactedOnce) return undefined;
    compactedOnce = true;
    return [
      { content: "CHECKPOINT-A", kind: "context.compaction", role: "user" },
      ...(await ctx.getHistory()).slice(-1),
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

    const session = await runCoreHarness({
      agent: {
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
      },
      input: "Which sources back the claim?",
      resolveModel: async (reference) =>
        reference.id === "anthropic/claude-haiku-4.5" ? compactionModel : turnModel,
      sessionId: "send-test",
    });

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

    const session = await runCoreHarness({
      agent: {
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
      },
      input: "Hello.",
      resolveModel: async () => turnModel,
      session: {
        compaction: {},
        continuationToken: "http:lazy",
        history: [],
        sessionId: "lazy-compaction-model",
      },
      sessionId: "lazy-compaction-model",
    });

    expect(turnBodies).toHaveLength(1);
    expect(seenPurposes).not.toContain("compaction");
    expect(JSON.stringify(session.history.at(-1))).toContain("Turn answer.");
  });

  it("reuses the live turn provider when compaction model middleware adds options to below()", async () => {
    const turnBodies: ResponsesBody[] = [];
    const turnModel = openaiWithFetch(turnBodies, () => textReply("Summary from live turn model."));
    let resolvedIds = 0;

    const session = await runCoreHarness({
      agent: {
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
      },
      input: "Which sources back the claim?",
      resolveModel: async () => {
        resolvedIds += 1;
        throw new Error("Should not re-resolve live turn model by ID.");
      },
      sessionId: "live-compaction-options",
    });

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

    await runCoreHarness({
      agent: {
        defaultTools: false,
        harness: defineHarness({
          compact: SUMMARIZE,
          model: async (ctx, below) =>
            ctx.purpose === "compaction" ? { model: compactionModel, reasoning: "high" } : below(),
        }),
        instructions: "You help Alice.",
        model: turnModel,
      },
      input: "Summarize this.",
      resolveModel: async () => turnModel,
      sessionId: "compaction-model-reasoning",
    });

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

    await runCoreHarness({
      agent: {
        defaultTools: false,
        harness: defineHarness({
          compact: async (ctx) => {
            const history = await ctx.getHistory();
            if (history.some((m) => m.kind === "context.compaction")) return undefined;
            const result = await ctx.call({
              instructions: "turn",
              messages: history,
              tools: "turn",
            });
            return [
              { content: result.text, kind: "context.compaction", role: "user" },
              ...history.slice(-1),
            ];
          },
          tools: {
            lookup: defineTool({
              description: "Look up a record.",
              execute: async () => "found",
              inputSchema: {},
            }),
          },
        }),
        instructions: "You help Alice.",
        model: turnModel,
      },
      input: "Answer in JSON.",
      resolveModel: async () => turnModel,
      session: {
        ...fresh(),
        outputSchema: {
          properties: { answer: { type: "string" } },
          required: ["answer"],
          type: "object",
        },
      },
      sessionId: "compaction-turn-tools-reply",
    });

    expect(turnBodies.length).toBeGreaterThanOrEqual(2);
    const namesOf = (body: ResponsesBody | undefined) =>
      ((body?.tools as { name?: string }[] | undefined) ?? []).map((t) => t.name);
    expect(namesOf(turnBodies[1])).toEqual(["lookup", "eve__reply"]);
    expect(namesOf(turnBodies[0])).toEqual(["lookup", "eve__reply"]);
  });

  it("propagates dynamic defineModel and providerOptions into defaultCompactionHarness and session.compact() without duplicate credential loads", async () => {
    const { defineModel } = await import("#models/definition.js");
    const { credentialedModel } = await import("#execution/model-port/call/credential.js");
    const { defaultCompactionHarness } =
      await import("#execution/compaction/strategies/default.js");

    const bodies: ResponsesBody[] = [];
    let tokenCalls = 0;
    const underlyingModel = openaiWithFetch(bodies, (body) =>
      body.store === false || JSON.stringify(body).includes("Conversation transcript")
        ? textReply("Compacted summary.")
        : textReply("Turn answer."),
    );
    const dynamicCredentialedModel = defineModel({
      auth: {
        getToken: async () => {
          tokenCalls += 1;
          return { token: `tok_${tokenCalls}` };
        },
      },
      authKey: "test-dyn-compact",
      create: () => underlyingModel as never,
      id: "openai/gpt-5",
    });

    const dynamicModelHarness = defineHarness({
      model: async () => ({
        model: dynamicCredentialedModel,
        modelContextWindowTokens: 50_000,
        modelOptions: {
          providerOptions: { openai: { user: "dyn-defined-user" } },
        },
      }),
      use: [defaultCompactionHarness],
    });

    const { harness, tools } = createCoreAgent({
      compaction: { threshold: 0.5 },
      defaultTools: false,
      harness: dynamicModelHarness,
      instructions: "You help Alice.",
      model: "openai/gpt-5",
    });

    const hostPorts = {
      auth: {
        modelCredentials: {
          credentialedModel: (model: unknown) => credentialedModel(model as never),
          credentialFailureMessage: () => "failed",
          prepareModelSignIn: () => {
            throw new Error("unexpected sign-in");
          },
        },
      },
    };

    const largeSession = () => ({
      ...fresh(),
      history: Array.from({ length: 14 }, (_, i) =>
        i % 2 === 0
          ? {
              content: `User turn ${i}: ${"detail ".repeat(1_200)}`,
              kind: "user" as const,
              role: "user" as const,
            }
          : {
              content: [{ text: `Reply ${i}: ${"note ".repeat(1_200)}`, type: "text" as const }],
              role: "assistant" as const,
            },
      ),
    });

    const compactKernel = createBareStepRunner({
      agent: { model: { id: "openai/gpt-5" }, thresholdPercent: 0.5 },
      compactOnly: true,
      handleEvent: foldingHandler(),
      harness,
      hostPorts,
      resolveModel: async () => {
        throw new Error("Should not fall back to resolveModel for defineModel.");
      },
      tools,
    });

    const compactSession = await runInContext(
      async () => (await compactKernel(largeSession(), {})).session,
      "dyn-define-model-compact",
    );
    expect(tokenCalls).toBe(1);
    expect(bodies.length).toBeGreaterThanOrEqual(1);
    for (const body of bodies) expect(body).toMatchObject({ user: "dyn-defined-user" });
    expect(JSON.stringify(compactSession.history)).toContain("Compacted summary.");

    bodies.length = 0;
    tokenCalls = 0;
    const turnKernel = createBareStepRunner({
      agent: { model: { id: "openai/gpt-5" }, thresholdPercent: 0.5 },
      handleEvent: foldingHandler(),
      harness,
      hostPorts,
      resolveModel: async () => {
        throw new Error("Should not fall back to resolveModel for defineModel.");
      },
      tools,
    });

    const turnSession = await runInContext(
      async () => await turn(turnKernel, largeSession(), "Continue with dynamic defineModel."),
      "dyn-define-model-turn",
    );
    expect(tokenCalls).toBe(1);
    expect(bodies.length).toBeGreaterThanOrEqual(2);
    for (const body of bodies) expect(body).toMatchObject({ user: "dyn-defined-user" });
    expect(JSON.stringify(turnSession.history)).toContain("Compacted summary.");
  });

  it("propagates dynamicModelSlotLayer providerOptions and merges compaction model middleware providerOptions in session.compact()", async () => {
    const { dynamicModelSlotLayer } = await import("#compiler/stack/compiled-stack.js");
    const { defaultCompactionHarness } =
      await import("#execution/compaction/strategies/default.js");

    const bodies: ResponsesBody[] = [];
    const liveModel = openaiWithFetch(bodies, () => textReply("Merged compaction summary."));

    const dynamicLayer = dynamicModelSlotLayer(
      { id: "model:agent", label: "agent.ts#model" },
      async () => ({
        model: liveModel,
        modelContextWindowTokens: 50_000,
        modelOptions: {
          providerOptions: {
            gateway: { tags: ["turn-tag"] },
            openai: { user: "turn-user" },
          },
        },
      }),
      async () => {
        const choice = {
          model: liveModel,
          reference: {
            contextWindowTokens: 50_000,
            id: "openai/gpt-5",
            providerOptions: {
              gateway: { tags: ["turn-tag"] },
              openai: { user: "turn-user" },
            },
          },
        };
        return { choice, live: choice };
      },
    );

    const compactionMiddleware = defineHarness({
      model: async (ctx, below) => {
        const base = await below();
        if (ctx.purpose === "compaction" && base !== undefined) {
          return {
            model: (typeof base === "object" && "model" in base ? base.model : base) as never,
            modelOptions: {
              providerOptions: {
                openai: { store: false },
              },
            },
          };
        }
        return base;
      },
      use: [defaultCompactionHarness],
    });

    const { harness: baseHarness, tools } = createCoreAgent({
      compaction: { threshold: 0.5 },
      defaultTools: false,
      harness: compactionMiddleware,
      instructions: "You help Alice.",
      model: "openai/gpt-5",
    });
    const harness = {
      ...baseHarness,
      layers: [...baseHarness.layers.filter((l) => l.id !== "core.model"), dynamicLayer],
    };

    const compactKernel = createBareStepRunner({
      agent: { model: { id: "openai/gpt-5" }, thresholdPercent: 0.5 },
      compactOnly: true,
      handleEvent: foldingHandler(),
      harness,
      resolveModel: async () => {
        throw new Error("Should reuse live dynamic model without calling resolveModel.");
      },
      tools,
    });

    const longSession = {
      ...fresh(),
      history: Array.from({ length: 14 }, (_, i) =>
        i % 2 === 0
          ? {
              content: `User turn ${i}: ${"detail ".repeat(1_200)}`,
              kind: "user" as const,
              role: "user" as const,
            }
          : {
              content: [{ text: `Reply ${i}: ${"note ".repeat(1_200)}`, type: "text" as const }],
              role: "assistant" as const,
            },
      ),
    };

    const compacted = await runInContext(
      async () => (await compactKernel(longSession, {})).session,
      "dyn-slot-compact-merge",
    );
    expect(bodies.length).toBeGreaterThanOrEqual(1);
    for (const body of bodies) expect(body).toMatchObject({ store: false, user: "turn-user" });
    expect(JSON.stringify(compacted.history)).toContain("Merged compaction summary.");
  });

  it("applies Anthropic conversation cache breakpoints on direct-call with promptCache: turn and omits them with promptCache: none", async () => {
    const prompts: LanguageModelV4CallOptions["prompt"][] = [];
    const anthropicModel = new MockLanguageModelV4({
      doStream: async (options) => {
        prompts.push(options.prompt);
        return textStreamResult("In-place summary.");
      },
      modelId: "claude-sonnet-4-6",
      provider: "anthropic.messages",
    });
    const compact: HarnessCompactionStrategy = async (ctx) => {
      if (!ctx.requested) return undefined;
      const messages: EveModelMessage[] = [
        ...((await ctx.getPromptMessages()) ?? (await ctx.getHistory())),
        { content: "Summarize the conversation so far.", kind: "user", role: "user" },
      ];
      await ctx.call({ messages, promptCache: "turn", tools: "turn" });
      await ctx.call({ messages, promptCache: "none", tools: "turn" });
      return undefined;
    };

    await runCoreHarness({
      agent: {
        defaultTools: false,
        harness: defineHarness({ compact }),
        instructions: "You help Alice.",
        model: "claude-sonnet-4-6",
        tools: {
          lookup: defineTool({
            description: "Find sources.",
            execute: async () => "Two cases.",
            inputSchema: {},
          }),
        },
      },
      compactOnly: true,
      resolveModel: async () => anthropicModel,
      session: {
        ...fresh(),
        history: [
          { content: "Review Alice's contract.", kind: "user", role: "user" },
          { content: [{ text: "I reviewed it.", type: "text" }], role: "assistant" },
          { content: "List open risks.", kind: "user", role: "user" },
        ],
      },
      sessionId: "direct-call-anthropic-cache",
    });

    expect(prompts).toHaveLength(2);
    const hasCacheControl = (message: LanguageModelV4CallOptions["prompt"][number]) =>
      (
        message.providerOptions as
          | { readonly anthropic?: { readonly cacheControl?: unknown } }
          | undefined
      )?.anthropic?.cacheControl !== undefined;

    const cachedConversation = prompts[0]!.filter((message) => message.role !== "system");
    expect(cachedConversation.filter(hasCacheControl)).toHaveLength(2);
    expect(hasCacheControl(cachedConversation.at(-1)!)).toBe(true);
    expect(
      hasCacheControl(cachedConversation.findLast((message) => message.role === "assistant")!),
    ).toBe(true);

    const uncachedConversation = prompts[1]!.filter((message) => message.role !== "system");
    expect(uncachedConversation.some(hasCacheControl)).toBe(false);
  });

  it("populates ctx.promptMessages with the triggering step's exact projected messages", async () => {
    const bodies: ResponsesBody[] = [];
    const seen: {
      history?: readonly EveModelMessage[];
      promptMessages?: readonly EveModelMessage[];
    } = {};
    const compact: HarnessCompactionStrategy = async (ctx) => {
      if (seen.promptMessages !== undefined) return undefined;
      seen.history = await ctx.getHistory();
      seen.promptMessages = await ctx.getPromptMessages();
      return undefined;
    };

    const { harness, modelReference, tools } = createCoreAgent({
      defaultTools: false,
      harness: defineHarness({ compact }),
      instructions: "You help Alice.",
      model: "gpt-5",
    });
    const kernel = createBareStepRunner({
      agent: { model: modelReference },
      handleEvent: foldingHandler(),
      harness,
      resolveModel: async () => openaiWithFetch(bodies),
      tools,
    });

    await runInContext(async () => {
      let stepped = await kernel(
        fresh(),
        attachClientContext({ message: "Which sources back the claim?" }, [
          "Client context:\nPage: /contracts/42",
        ]),
      );
      while (stepped.outcome.kind === "continue") stepped = await kernel(stepped.session);
    }, "prompt-messages-test");

    expect(seen.promptMessages).toBeDefined();
    expect(JSON.stringify(seen.history)).not.toContain("Page: /contracts/42");
    expect(JSON.stringify(seen.promptMessages)).toContain("Page: /contracts/42");
    expect(JSON.stringify(seen.promptMessages)).toContain("Which sources back the claim?");
    expect(seen.promptMessages!.length).toBe(seen.history!.length + 1);
  });
});
