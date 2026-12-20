import { describe, expect, it } from "vitest";
import { createCoreSession, memory } from "#embed/core-session.js";
import { defineHarness } from "#shared/harness-definition.js";
import { createScriptedModel } from "#testing/scripted-model.js";

describe("defineHarness seams and durable turn metadata", () => {
  it("exposes durable ctx.turn.metadata across multi-step turns in model and selectTools", async () => {
    const seenInModel: unknown[] = [];
    const seenInSelectTools: unknown[] = [];
    const scripted = createScriptedModel([
      { toolCall: { id: "c1", input: {}, name: "ping" } },
      "Done.",
    ]);
    const harness = defineHarness({
      model(ctx, below) {
        seenInModel.push(ctx.turn?.metadata);
        return below();
      },
      selectTools(ctx, below) {
        seenInSelectTools.push(ctx.turn?.metadata);
        return below();
      },
    });
    const session = createCoreSession({
      agent: {
        harness,
        instructions: "Test agent.",
        model: scripted.model,
        tools: { ping: { description: "Ping.", execute: async () => ({ ok: true }) } } as never,
      },
      sessionId: "turn-metadata-test",
      storage: memory(),
    });
    try {
      const metadata = { requestId: "req-42", tier: "pro" };
      const outcome = await session.send("Run ping.", { metadata });
      expect(outcome.status).toBe("idle");
      expect(outcome.settledTurn?.output).toBe("Done.");
      expect(seenInModel.length).toBeGreaterThanOrEqual(2);
      expect(seenInModel.every((entry) => JSON.stringify(entry) === JSON.stringify(metadata))).toBe(
        true,
      );
      expect(seenInSelectTools.length).toBeGreaterThanOrEqual(2);
      expect(
        seenInSelectTools.every((entry) => JSON.stringify(entry) === JSON.stringify(metadata)),
      ).toBe(true);
    } finally {
      await session.close();
    }
  });

  it("cancels a turn when next() returns { cancel }", async () => {
    const scripted = createScriptedModel(["Draft reply."]);
    const harness = defineHarness({
      next() {
        return { cancel: "stopped by harness policy" };
      },
    });
    const session = createCoreSession({
      agent: {
        harness,
        instructions: "Test agent.",
        model: scripted.model,
      },
      sessionId: "harness-next-cancel-test",
      storage: memory(),
    });
    try {
      const outcome = await session.send("Hello.");
      expect(outcome.status).toBe("idle");
      const events = [];
      for await (const event of session.stream({ follow: false })) {
        events.push(event);
      }
      const settled = events.find((e) => e.type === "turn.settled");
      expect(settled?.type === "turn.settled" ? settled.data.outcome : undefined).toBe("cancelled");
    } finally {
      await session.close();
    }
  });

  it("forwards HarnessRequest.headers to the model call and exposes providerMetadata on model.settled", async () => {
    const observedHeaders: unknown[] = [];
    const observedProviderMeta: unknown[] = [];
    const baseModel = createScriptedModel(["Hello back."]).model;
    const wrappedModel: typeof baseModel = Object.assign(
      Object.create(Object.getPrototypeOf(baseModel)),
      baseModel,
      {
        async doStream(options: Parameters<typeof baseModel.doStream>[0]) {
          observedHeaders.push(options.headers);
          const chunks = [
            { id: "t1", type: "text-start" as const },
            { delta: "Hello back.", id: "t1", type: "text-delta" as const },
            { id: "t1", type: "text-end" as const },
            {
              finishReason: { raw: undefined, unified: "stop" as const },
              providerMetadata: { acme: { traceId: "tr-99" } },
              type: "finish" as const,
              usage: {
                inputTokens: {
                  cacheRead: 0,
                  cacheWrite: 0,
                  noCache: 10,
                  total: 10,
                },
                outputTokens: { reasoning: 0, text: 5, total: 5 },
              },
            },
          ];
          return {
            stream: new ReadableStream({
              start(controller) {
                for (const chunk of chunks) controller.enqueue(chunk);
                controller.close();
              },
            }),
          };
        },
      },
    );
    const harness = defineHarness({
      on: {
        "model.settled": (event) => {
          observedProviderMeta.push(event.data.providerMetadata);
        },
      },
      async request(_ctx, below) {
        const req = await below();
        return {
          ...req,
          headers: { ...req.headers, "x-custom-seam": "yes" },
        };
      },
    });
    const session = createCoreSession({
      agent: {
        harness,
        instructions: "Test agent.",
        model: wrappedModel,
      },
      sessionId: "harness-headers-provider-meta-test",
      storage: memory(),
    });
    try {
      const outcome = await session.send("Ping.");
      expect(outcome.status).toBe("idle");
      expect(observedHeaders).toEqual([expect.objectContaining({ "x-custom-seam": "yes" })]);
      expect(observedProviderMeta).toEqual([
        expect.objectContaining({ acme: { traceId: "tr-99" } }),
      ]);
    } finally {
      await session.close();
    }
  });
});
