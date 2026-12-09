import { describe, expect, it } from "vitest";

import { ContextContainer, contextStorage } from "#context/container.js";
import { createCoreAgent, defineTool } from "#embed/core-agent.js";
import { createTestKernel } from "#internal/testing/kernel.js";
import { foldingHandler } from "#internal/testing/session-machine.js";
import { SessionAgentKey } from "#runtime/sessions/runtime-context-keys.js";
import { defineHarness, defineInternalHarness, type Harness } from "#shared/harness-definition.js";
import {
  INJECTED,
  type ResponsesBody,
  fresh,
  kernelFor,
  openaiWithFetch,
  textReply,
  turn,
} from "#internal/testing/openai-responses.js";
import { withoutInjected } from "#public/experimental/compaction/injected.js";
import type { CompactionStrategy } from "#shared/compaction-strategy.js";
import type { StoredHistoryMessage } from "#shared/history-message.js";

const SUMMARIZE: CompactionStrategy = async (ctx) => {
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

function withHarness(
  model: ReturnType<typeof openaiWithFetch>,
  harness: Harness,
  compact: CompactionStrategy,
  compactOnly = false,
) {
  const { agent, tools, modelReference } = createCoreAgent({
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
        kernelFor(SUMMARIZE, openaiWithFetch(bodies), providers),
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
      kernelFor(SUMMARIZE, model, [], { compactOnly: true })(fresh(), {}),
    );
    await contextStorage.run(new ContextContainer(), () =>
      turn(kernelFor(SUMMARIZE, model), fresh(), "Which sources back the claim?"),
    );

    const [manual, ofTurn] = bodies;
    expect(manual!.input[0]).toEqual(ofTurn!.input[0]);
  });

  it("rejects a second below() after a successful compaction attempt", async () => {
    const bodies: ResponsesBody[] = [];
    let repeat: PromiseSettledResult<unknown> | undefined;
    const harness = defineInternalHarness({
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

  it("applies call middleware notes, reasoning and tool overrides to the compaction request", async () => {
    const bodies: ResponsesBody[] = [];
    const harness = defineInternalHarness({
      call: (_ctx, below) =>
        below({
          disabledProviderTools: new Set(["lookup"]),
          extraSystemNote: "Keep case names.",
          maxOutputTokens: 2_000,
          messages: [{ content: "Review this replacement prompt.", role: "user" }],
          reasoning: "low",
          trailingUserNote: "Omit duplicate citations.",
        }),
    });
    const compact: CompactionStrategy = async (ctx) => {
      if (!ctx.requested) return;
      await ctx.call({ messages: withoutInjected(ctx.history), tools: "turn" });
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
  const harness = defineInternalHarness({
    call: (ctx, below) => below({ messages: [...(ctx.request.messages ?? [])] }),
  });
  const compact: CompactionStrategy = (ctx) =>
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
