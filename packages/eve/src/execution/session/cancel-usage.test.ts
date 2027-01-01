import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";

import { createCoreSession, memory, type CoreSessionHandle } from "#embed/core-session.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import { createScriptedModel, usage } from "#testing/scripted-model.js";

const ALICE = {
  attributes: {},
  authenticator: "test",
  issuer: "test",
  principalId: "alice",
  principalType: "user" as const,
};

type StreamResult = Awaited<ReturnType<MockLanguageModelV4["doStream"]>>;

function hangingModel(onAbort: "report-usage" | "close") {
  return new MockLanguageModelV4({
    doStream: async (options: LanguageModelV4CallOptions): Promise<StreamResult> => ({
      stream: new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          controller.enqueue({ id: "t", type: "text-start" });
          controller.enqueue({ delta: "Once upon a time, ", id: "t", type: "text-delta" });
          options.abortSignal?.addEventListener(
            "abort",
            () => {
              if (onAbort === "report-usage") {
                controller.enqueue({
                  finishReason: { raw: "aborted", unified: "other" },
                  type: "finish",
                  usage: {
                    ...usage,
                    inputTokens: { ...usage.inputTokens, noCache: 120, total: 120 },
                    outputTokens: { ...usage.outputTokens, text: 37, total: 37 },
                  },
                });
              }
              controller.close();
            },
            { once: true },
          );
        },
      }) as StreamResult["stream"],
    }),
    modelId: "gpt-5.5",
    provider: "openai",
  });
}

async function cancelMidGeneration(
  onAbort: "report-usage" | "close",
): Promise<SessionStreamEvent[]> {
  let cancelled = false;
  let session!: CoreSessionHandle;
  session = createCoreSession({
    agent: {
      model: hangingModel(onAbort),
      modelContextWindowTokens: 200_000,
    },
    onEvent(publication) {
      const facts = Array.isArray(publication) ? publication : [publication];
      if (!cancelled && facts.some((fact) => fact.type === "content.delta")) {
        cancelled = true;
        void session.cancel();
      }
    },
    storage: memory(),
  });
  try {
    await session.send("Tell me a long story.", { auth: ALICE });
    const events: SessionStreamEvent[] = [];
    for await (const event of session.stream({ follow: false })) events.push(event);
    return events;
  } finally {
    session.close();
  }
}

function runUsage(events: readonly SessionStreamEvent[], runId: string) {
  return events.flatMap((event, index) =>
    event.type === "usage.recorded" &&
    event.data.owner !== undefined &&
    "runId" in event.data.owner &&
    event.data.owner.runId === runId
      ? [{ index, usage: event.data.usage }]
      : [],
  );
}

describe("a turn cancelled mid-generation", () => {
  it("records the usage the provider reports on abort for the interrupted run", async () => {
    const events = await cancelMidGeneration("report-usage");

    expect(events.find((event) => event.type === "turn.settled")?.data).toMatchObject({
      outcome: "cancelled",
    });
    const settled = events.findIndex(
      (event) =>
        event.type === "model.settled" &&
        (event.data as { outcome?: string }).outcome === "interrupted",
    );
    expect(settled).toBeGreaterThan(-1);
    const { runId } = events[settled]!.data as { runId: string };
    const recorded = runUsage(events, runId);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]!.usage).toMatchObject({ inputTokens: 120, outputTokens: 37 });
    expect(recorded[0]!.index).toBeLessThan(settled);
  });

  it("records no usage when the provider closes without reporting any", async () => {
    const events = await cancelMidGeneration("close");

    expect(events.find((event) => event.type === "turn.settled")?.data).toMatchObject({
      outcome: "cancelled",
    });
    const interrupted = events.find(
      (event) =>
        event.type === "model.settled" &&
        (event.data as { outcome?: string }).outcome === "interrupted",
    );
    expect(interrupted).toBeDefined();
    expect(runUsage(events, (interrupted!.data as { runId: string }).runId)).toEqual([]);
  });

  it("still records usage for a run that completes", async () => {
    const session = createCoreSession({
      agent: {
        model: createScriptedModel(["The end."], { modelId: "gpt-5.5", provider: "openai" }).model,
        modelContextWindowTokens: 200_000,
      },
      storage: memory(),
    });
    try {
      await session.send("Tell me a short story.", { auth: ALICE });
      const events: SessionStreamEvent[] = [];
      for await (const event of session.stream({ follow: false })) events.push(event);
      const settled = events.find((event) => event.type === "model.settled");
      expect(settled).toBeDefined();
      expect(runUsage(events, (settled!.data as { runId: string }).runId)).toHaveLength(1);
    } finally {
      session.close();
    }
  });
});
