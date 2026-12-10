// @linux-only: cancelled-turn usage; in-process session cells
import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";

import { defineDynamic } from "#dynamic/definition.js";
import { resumeRoutedHook } from "#execution/hosts.js";
import {
  sessionCommandHookToken,
  sessionInboxHookToken,
} from "#execution/session-inbox/address.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { createTestRuntime } from "#testing/app-harness.js";
import { textStreamResult, usage } from "#testing/approval-resume.js";
import { buildSerializedContext } from "#testing/entry-test-helpers.js";
import { captureTurnEvents } from "#testing/events.js";
import { startTestSession } from "#testing/test-session-hosts.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import { defineAgent } from "#definitions/authoring/agent.js";

vi.setConfig({ testTimeout: 60_000 });

const ALICE = {
  attributes: {},
  authenticator: "test",
  issuer: "test",
  principalId: "alice",
  principalType: "user" as const,
};

type StreamResult = Awaited<ReturnType<MockLanguageModelV4["doStream"]>>;

function hangingModel(onAbort: "report-usage" | "close") {
  return markMockModel(
    new MockLanguageModelV4({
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
    }),
  );
}

async function cancelMidGeneration(
  name: string,
  onAbort: "report-usage" | "close",
): Promise<SessionStreamEvent[]> {
  const model = hangingModel(onAbort);
  const runtime = await createTestRuntime({
    agent: {
      definition: defineAgent({
        model: defineDynamic(() => ({ model, modelContextWindowTokens: 200_000 })),
      }),
      name,
    },
  });
  return await runtime.run(async () => {
    const run = await startTestSession("in-process", {
      input: { message: "Tell me a long story." },
      kind: "initial",
      ownerDeploymentId: "dpl_inline",
      serializedContext: buildSerializedContext({
        auth: ALICE,
        channelKind: "http",
        continuationToken: `http:${name}`,
      }),
    });
    const stream = captureTurnEvents(run);
    try {
      const streamed = await stream.nextUntil((event) => event.type === "content.delta");
      await resumeRoutedHook(sessionInboxHookToken(sessionCommandHookToken(run.runId)), {
        auth: ALICE,
        deliveryId: "control_0",
        kind: "cancel",
      });
      return [...streamed, ...(await stream.nextUntil((event) => event.type === "turn.settled"))];
    } finally {
      stream.dispose();
      await run.cancel().catch(() => {});
    }
  });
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
    const events = await cancelMidGeneration("cancel-usage-reported", "report-usage");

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
    const events = await cancelMidGeneration("cancel-usage-unreported", "close");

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
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async () => textStreamResult("The end."),
        modelId: "gpt-5.5",
        provider: "openai",
      }),
    );
    const name = "cancel-usage-control";
    const runtime = await createTestRuntime({
      agent: {
        definition: defineAgent({
          model: defineDynamic(() => ({ model, modelContextWindowTokens: 200_000 })),
        }),
        name,
      },
    });
    const events = await runtime.run(async () => {
      const run = await startTestSession("in-process", {
        input: { message: "Tell me a short story." },
        kind: "initial",
        ownerDeploymentId: "dpl_inline",
        serializedContext: buildSerializedContext({
          auth: ALICE,
          channelKind: "http",
          continuationToken: `http:${name}`,
        }),
      });
      const stream = captureTurnEvents(run);
      try {
        return await stream.nextTurn();
      } finally {
        stream.dispose();
        await run.cancel().catch(() => {});
      }
    });
    expect(runUsage(events, "run_0")).toHaveLength(1);
  });
});
