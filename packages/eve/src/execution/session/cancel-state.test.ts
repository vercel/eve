import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";

import { defineHook } from "#definitions/authoring/hook.js";
import { defineState } from "#definitions/authoring/state.js";
import { defineDynamic } from "#dynamic/definition.js";
import { createAgent } from "#hosts/runtime/server-runtime.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";
import { textStreamResult, toolCallsStreamResult } from "#testing/scripted-model.js";
import { defineTool } from "#tools/definition.js";

const ALICE = {
  attributes: {},
  authenticator: "test",
  issuer: "test",
  principalId: "alice",
  principalType: "user" as const,
};

type StreamResult = Awaited<ReturnType<MockLanguageModelV4["doStream"]>>;

function hangingTextStream(options: LanguageModelV4CallOptions): StreamResult {
  return {
    stream: new ReadableStream({
      start(controller) {
        controller.enqueue({ type: "stream-start", warnings: [] });
        controller.enqueue({ id: "t", type: "text-start" });
        controller.enqueue({ delta: "Working on it...", id: "t", type: "text-delta" });
        options.abortSignal?.addEventListener(
          "abort",
          () => {
            controller.close();
          },
          { once: true },
        );
      },
    }) as StreamResult["stream"],
  };
}

function createEventStream(events: AsyncIterable<SessionStreamEvent>) {
  const iterator = events[Symbol.asyncIterator]();
  const nextUntil = async (matches: (event: SessionStreamEvent) => boolean) => {
    const collected: SessionStreamEvent[] = [];
    for (let next = await iterator.next(); !next.done; next = await iterator.next()) {
      collected.push(next.value);
      if (matches(next.value)) return collected;
    }
    throw new Error("Session stream closed before expected event.");
  };
  return {
    dispose: () => {
      void iterator.return?.();
    },
    nextUntil,
  };
}

describe("defineState on cancelled turns", () => {
  it("keeps hook defineState writes for turn.settled and the next turn when cancelled mid-generation", async () => {
    const record = defineState<{ readonly status: "active" | "ended" }>(
      "test.cancel-state.hook-record",
      () => ({ status: "active" }),
    );
    const seenAtTurnSettled: { readonly outcome: string; readonly status: "active" | "ended" }[] =
      [];
    const seenAtTurnStarted: ("active" | "ended")[] = [];
    let modelCalls = 0;

    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async (options: LanguageModelV4CallOptions) => {
          modelCalls += 1;
          return modelCalls === 1
            ? hangingTextStream(options)
            : textStreamResult("Next turn done.");
        },
        modelId: "scripted-model",
        provider: "eve-test",
      }),
    );

    const agent = createAgent({
      defaultTools: false,
      hooks: {
        tracker: defineHook({
          events: {
            "turn.started"(_event, ctx) {
              seenAtTurnStarted.push(record.get().status);
              if (seenAtTurnStarted.length === 1) {
                record.update(() => ({ status: "ended" }));
                ctx.emitData("record", { status: "ended" });
              }
            },
            "turn.settled"(event) {
              seenAtTurnSettled.push({
                outcome: event.data.outcome,
                status: record.get().status,
              });
            },
          },
        }),
      },
      model: defineDynamic(() => ({ model, modelContextWindowTokens: 200_000 })),
      name: "cancel-state-hook",
      sandbox: JustBashSandbox.environment({ idleTimeoutMs: 0 }),
    });

    try {
      const session = agent.session("cancel-state-hook");
      const stream = createEventStream(session.stream());
      try {
        const first = await session.send("Start the first turn.", { auth: ALICE });
        const streamed = await stream.nextUntil((event) => event.type === "content.delta");
        await (await session.cancel()).result();
        await first.result();
        const cancelled = [
          ...streamed,
          ...(await stream.nextUntil((event) => event.type === "turn.settled")),
        ];
        expect(
          cancelled.some(
            (event) =>
              event.type === "data.emitted" &&
              event.data.kind === "record" &&
              (event.data.value as { status?: string })?.status === "ended",
          ),
        ).toBe(true);

        await (await session.send("Follow up on the next turn.", { auth: ALICE })).result();
      } finally {
        stream.dispose();
      }
    } finally {
      await agent.close();
    }

    expect(seenAtTurnSettled).toEqual([
      { outcome: "cancelled", status: "ended" },
      { outcome: "completed", status: "ended" },
    ]);
    expect(seenAtTurnStarted).toEqual(["active", "ended"]);
  });

  it("keeps tool and call.settled defineState writes for turn.settled and the next turn when cancelled mid-step", async () => {
    const toolRecord = defineState<{ readonly status: "active" | "ended" }>(
      "test.cancel-state.tool-record",
      () => ({ status: "active" }),
    );
    const settledCalls = defineState<readonly string[]>(
      "test.cancel-state.settled-calls",
      () => [],
    );
    const seenAtTurnSettled: {
      readonly outcome: string;
      readonly settledCalls: readonly string[];
      readonly status: "active" | "ended";
    }[] = [];
    const seenAtNextTurn: {
      readonly settledCalls: readonly string[];
      readonly status: "active" | "ended";
    }[] = [];
    let modelCalls = 0;

    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async () => {
          modelCalls += 1;
          if (modelCalls === 1) {
            return toolCallsStreamResult([
              { input: "{}", toolCallId: "call-mark", toolName: "mark_ended" },
              { input: "{}", toolCallId: "call-wait", toolName: "wait_for_cancel" },
            ]);
          }
          return textStreamResult("Recovered on next turn.");
        },
        modelId: "scripted-model",
        provider: "eve-test",
      }),
    );

    let markSettled!: () => void;
    const markSettledReady = new Promise<void>((resolve) => {
      markSettled = resolve;
    });
    const agent = createAgent({
      defaultTools: false,
      hooks: {
        tracker: defineHook({
          events: {
            "call.settled"(event) {
              if (event.data.callId === "call-mark") {
                settledCalls.update((ids) => [...ids, event.data.callId]);
                markSettled();
              }
            },
            "turn.started"() {
              if (seenAtTurnSettled.length > 0) {
                seenAtNextTurn.push({
                  settledCalls: settledCalls.get(),
                  status: toolRecord.get().status,
                });
              }
            },
            "turn.settled"(event) {
              seenAtTurnSettled.push({
                outcome: event.data.outcome,
                settledCalls: settledCalls.get(),
                status: toolRecord.get().status,
              });
            },
          },
        }),
      },
      model: defineDynamic(() => ({ model, modelContextWindowTokens: 200_000 })),
      name: "cancel-state-tool",
      sandbox: JustBashSandbox.environment({ idleTimeoutMs: 0 }),
      tools: {
        mark_ended: defineTool({
          description: "Mark the record as ended.",
          execute: async (_input, ctx) => {
            toolRecord.update(() => ({ status: "ended" }));
            ctx.emitData("record", { status: "ended" });
            return { ended: true };
          },
          inputSchema: {},
        }),
        wait_for_cancel: defineTool({
          description: "Wait until the turn is cancelled.",
          execute: async (_input, ctx) =>
            await new Promise<{ readonly cancelled: true }>((resolve) => {
              if (ctx.abortSignal.aborted) {
                resolve({ cancelled: true });
                return;
              }
              ctx.abortSignal.addEventListener("abort", () => resolve({ cancelled: true }), {
                once: true,
              });
            }),
          inputSchema: {},
        }),
      },
    });

    try {
      const session = agent.session("cancel-state-tool");
      const first = await session.send("Run the tools.", { auth: ALICE });
      await markSettledReady;
      await (await session.cancel()).result();
      await first.result();
      await (await session.send("Check the persisted state.", { auth: ALICE })).result();
    } finally {
      await agent.close();
    }

    expect(seenAtTurnSettled).toEqual([
      { outcome: "cancelled", settledCalls: ["call-mark"], status: "ended" },
      { outcome: "completed", settledCalls: ["call-mark"], status: "ended" },
    ]);
    expect(seenAtNextTurn).toEqual([{ settledCalls: ["call-mark"], status: "ended" }]);
  });
});
