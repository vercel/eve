import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";

import { createChannelDeliveryMetadata } from "#channel/delivery-metadata.js";
import { ResponseSegment } from "#client/session-utils.js";
import { defineHook } from "#definitions/authoring/hook.js";
import { defineState } from "#definitions/authoring/state.js";
import { defineDynamic } from "#dynamic/definition.js";
import { createAgent } from "#embed/create-agent.js";
import { createLocalRuntime } from "#hosts/local/runtime.js";
import { workflowStepHost } from "#testing/session-host/in-process-host.js";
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

function createEventStream(events: ReadableStream<SessionStreamEvent>) {
  const reader = events.getReader();
  const nextUntil = async (matches: (event: SessionStreamEvent) => boolean) => {
    const collected: SessionStreamEvent[] = [];
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      collected.push(next.value);
      if (matches(next.value)) return collected;
    }
    throw new Error("Session stream closed before expected event.");
  };
  return {
    dispose: () => {
      try {
        reader.releaseLock();
      } catch {}
    },
    nextTurn: () => {
      const segment = new ResponseSegment();
      return nextUntil((event) => segment.observe(event));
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

    const agent = await createAgent({
      appRoot: "/virtual/eve-memory-app",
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

    const runtime = createLocalRuntime({ agent }, { stepHost: workflowStepHost() });
    try {
      const handle = await runtime.createSession({
        adapter: { kind: "http", state: {} },
        auth: ALICE,
        continuationToken: "http:cancel-state-hook",
        input: { message: "Start the first turn." },
      });
      const stream = createEventStream(handle.events);
      try {
        const streamed = await stream.nextUntil((event) => event.type === "content.delta");
        await runtime.dispatchSession({
          command: {
            auth: ALICE,
            deliveryId: "cancel-1",
            kind: "cancel",
          },
          sessionId: handle.sessionId,
        });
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

        await runtime.dispatchSession({
          command: {
            auth: ALICE,
            delivery: createChannelDeliveryMetadata({ channelKind: "http", channelName: "test" }),
            kind: "send",
            payload: { message: "Follow up on the next turn." },
          },
          sessionId: handle.sessionId,
        });
        await stream.nextTurn();
      } finally {
        stream.dispose();
      }
    } finally {
      await runtime.dispose();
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

    const agent = await createAgent({
      appRoot: "/virtual/eve-memory-app",
      defaultTools: false,
      hooks: {
        tracker: defineHook({
          events: {
            "call.settled"(event) {
              if (event.data.callId === "call-mark") {
                settledCalls.update((ids) => [...ids, event.data.callId]);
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

    const runtime = createLocalRuntime({ agent }, { stepHost: workflowStepHost() });
    try {
      const handle = await runtime.createSession({
        adapter: { kind: "http", state: {} },
        auth: ALICE,
        continuationToken: "http:cancel-state-tool",
        input: { message: "Run the tools." },
      });
      const stream = createEventStream(handle.events);
      try {
        await stream.nextUntil(
          (event) => event.type === "call.settled" && event.data.callId === "call-mark",
        );
        await runtime.dispatchSession({
          command: {
            auth: ALICE,
            deliveryId: "cancel-2",
            kind: "cancel",
          },
          sessionId: handle.sessionId,
        });
        await stream.nextUntil((event) => event.type === "turn.settled");

        await runtime.dispatchSession({
          command: {
            auth: ALICE,
            delivery: createChannelDeliveryMetadata({ channelKind: "http", channelName: "test" }),
            kind: "send",
            payload: { message: "Check the persisted state." },
          },
          sessionId: handle.sessionId,
        });
        await stream.nextTurn();
      } finally {
        stream.dispose();
      }
    } finally {
      await runtime.dispose();
    }

    expect(seenAtTurnSettled).toEqual([
      { outcome: "cancelled", settledCalls: ["call-mark"], status: "ended" },
      { outcome: "completed", settledCalls: ["call-mark"], status: "ended" },
    ]);
    expect(seenAtNextTurn).toEqual([{ settledCalls: ["call-mark"], status: "ended" }]);
  });
});
