// @linux-only: cancelled-turn defineState persistence; in-process session cells
import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";

import { createChannelDeliveryMetadata } from "#channel/delivery-metadata.js";
import { defineAgent } from "#definitions/authoring/agent.js";
import { defineHook } from "#definitions/authoring/hook.js";
import { defineState } from "#definitions/authoring/state.js";
import { defineDynamic } from "#dynamic/definition.js";
import { resumeRoutedHook } from "#execution/hosts.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { sessionCommandHookToken, sessionInboxHookToken } from "#shared/session-inbox-address.js";
import { createTestRuntime } from "#testing/app-harness.js";
import { textStreamResult, toolCallsStreamResult } from "#testing/approval-resume.js";
import { buildSerializedContext } from "#testing/entry-test-helpers.js";
import { captureTurnEvents } from "#testing/events.js";
import { startInProcessTestSession } from "#testing/in-process-session-host.js";
import { defineTool } from "#tools/definition.js";

vi.setConfig({ testTimeout: 60_000 });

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

    const runtime = await createTestRuntime({
      agent: {
        definition: defineAgent({
          model: defineDynamic(() => ({ model, modelContextWindowTokens: 200_000 })),
        }),
        name: "cancel-state-hook",
      },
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
    });

    await runtime.run(async () => {
      const run = await startInProcessTestSession({
        input: { message: "Start the first turn." },
        kind: "initial",
        ownerDeploymentId: "dpl_inline",
        serializedContext: buildSerializedContext({
          auth: ALICE,
          channelKind: "http",
          continuationToken: "http:cancel-state-hook",
        }),
      });
      const stream = captureTurnEvents(run);
      try {
        const streamed = await stream.nextUntil((event) => event.type === "content.delta");
        await resumeRoutedHook(sessionInboxHookToken(sessionCommandHookToken(run.runId)), {
          auth: ALICE,
          deliveryId: "cancel-1",
          kind: "cancel",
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

        await resumeRoutedHook(sessionInboxHookToken(sessionCommandHookToken(run.runId)), {
          auth: ALICE,
          delivery: createChannelDeliveryMetadata({ channelKind: "http", channelName: "test" }),
          kind: "send",
          payload: { message: "Follow up on the next turn." },
        });
        await stream.nextTurn();
      } finally {
        stream.dispose();
        await run.cancel().catch(() => {});
      }
    });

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

    const runtime = await createTestRuntime({
      agent: {
        definition: defineAgent({
          model: defineDynamic(() => ({ model, modelContextWindowTokens: 200_000 })),
        }),
        name: "cancel-state-tool",
      },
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

    await runtime.run(async () => {
      const run = await startInProcessTestSession({
        input: { message: "Run the tools." },
        kind: "initial",
        ownerDeploymentId: "dpl_inline",
        serializedContext: buildSerializedContext({
          auth: ALICE,
          channelKind: "http",
          continuationToken: "http:cancel-state-tool",
        }),
      });
      const stream = captureTurnEvents(run);
      try {
        await stream.nextUntil(
          (event) => event.type === "call.settled" && event.data.callId === "call-mark",
        );
        await resumeRoutedHook(sessionInboxHookToken(sessionCommandHookToken(run.runId)), {
          auth: ALICE,
          deliveryId: "cancel-2",
          kind: "cancel",
        });
        await stream.nextUntil((event) => event.type === "turn.settled");

        await resumeRoutedHook(sessionInboxHookToken(sessionCommandHookToken(run.runId)), {
          auth: ALICE,
          delivery: createChannelDeliveryMetadata({ channelKind: "http", channelName: "test" }),
          kind: "send",
          payload: { message: "Check the persisted state." },
        });
        await stream.nextTurn();
      } finally {
        stream.dispose();
        await run.cancel().catch(() => {});
      }
    });

    expect(seenAtTurnSettled).toEqual([
      { outcome: "cancelled", settledCalls: ["call-mark"], status: "ended" },
      { outcome: "completed", settledCalls: ["call-mark"], status: "ended" },
    ]);
    expect(seenAtNextTurn).toEqual([{ settledCalls: ["call-mark"], status: "ended" }]);
  });
});
