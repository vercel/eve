// @linux-only: usage accounting
import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";

import { createCoreSession } from "#embed/core-session.js";
import { recordUsage } from "#harness/usage-sink.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { createTestRuntime } from "#testing/app-harness.js";
import { textStreamResult, toolCallStreamResult } from "#testing/approval-resume.js";
import { buildSerializedContext, withTimeout } from "#testing/entry-test-helpers.js";
import { captureTurnEvents, filterEventsByType } from "#testing/events.js";
import { startInProcessTestSession } from "#testing/in-process-session-host.js";
import { defineAgent } from "#definitions/authoring/agent.js";
import { defineHook } from "#definitions/authoring/hook.js";
import {
  defineDynamic as defineDynamicInstructions,
  defineInstructions,
} from "#definitions/authoring/instructions.js";
import { defineDynamic } from "#definitions/authoring/model.js";
import { defineHarness } from "#shared/harness-definition.js";
import { defineTool } from "#tools/definition.js";

describe("usage a session's code records", () => {
  it("counts against the tool call that spent it, and ownerless from a dynamic value", async () => {
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async (options: LanguageModelV4CallOptions) =>
          options.prompt.at(-1)?.role === "tool"
            ? textStreamResult("Summarized.")
            : toolCallStreamResult({ input: "{}", toolCallId: "call-1", toolName: "summarize" }),
        modelId: "gpt-5.5",
        provider: "openai",
      }),
    );
    const runtime = await createTestRuntime({
      agent: {
        definition: defineAgent({
          experimental: {
            compaction: async () => {
              await recordUsage({ inputTokens: 6, outputTokens: 1 });
              return undefined;
            },
          },
          model: defineDynamic(() => ({ model, modelContextWindowTokens: 200_000 })),
        }),
        name: "usage-sink",
      },
      tools: {
        summarize: defineTool({
          description: "Summarize Alice's notes with a model of its own.",
          execute: async function* () {
            yield { summary: "One note." };
            await recordUsage({ inputTokens: 40, outputTokens: 8 });
            yield { summary: "Two notes." };
          },
          inputSchema: {},
        }),
      },
      instructions: {
        brief: defineDynamicInstructions(async () => {
          await recordUsage({ inputTokens: 5, outputTokens: 1 });
          return defineInstructions({ content: "Be brief." });
        }),
      },
      hooks: {
        audit: defineHook({
          events: {
            async "call.progress"() {
              await recordUsage({ inputTokens: 2, outputTokens: 1 });
            },
            async "call.settled"() {
              await recordUsage({ inputTokens: 3, outputTokens: 1 });
            },
          },
        }),
      },
    });
    const events = await runtime.run(async () => {
      const run = await startInProcessTestSession({
        input: { message: "Summarize my notes." },
        kind: "initial",
        ownerDeploymentId: "dpl_inline",
        serializedContext: buildSerializedContext({
          channelKind: "http",
          continuationToken: `http:usage-sink-${Math.random()}`,
        }),
      });
      const stream = captureTurnEvents(run);
      try {
        return await withTimeout(stream.nextTurn(), "turn");
      } finally {
        stream.dispose();
        await run.cancel();
      }
    });

    const auxiliary = filterEventsByType(events, "usage.recorded").filter(
      (event) => event.data.kind === "auxiliary",
    );
    expect(auxiliary).toContainEqual(
      expect.objectContaining({
        data: expect.objectContaining({
          owner: { callId: "call-1" },
          usage: expect.objectContaining({ inputTokens: 40, outputTokens: 8 }),
        }),
      }),
    );
    expect(auxiliary).toContainEqual(
      expect.objectContaining({
        data: { kind: "auxiliary", usage: expect.objectContaining({ inputTokens: 5 }) },
      }),
    );
    for (const inputTokens of [2, 3, 6]) {
      expect(auxiliary).toContainEqual(
        expect.objectContaining({
          data: { kind: "auxiliary", usage: expect.objectContaining({ inputTokens }) },
        }),
      );
    }

    const coreEvents: unknown[] = [];
    const coreSession = createCoreSession({
      agent: {
        harness: defineHarness({
          instructions: async (_ctx, below) => {
            await recordUsage({ inputTokens: 4, outputTokens: 1 });
            return await below();
          },
        }),
        model,
        modelContextWindowTokens: 200_000,
        tools: {
          summarize: defineTool({
            description: "Summarize Alice's notes.",
            execute: async () => ({ summary: "Done." }),
            inputSchema: {},
          }),
        },
      },
      onEvent(publication) {
        if (Array.isArray(publication)) coreEvents.push(...publication);
      },
    });
    try {
      await coreSession.send("Summarize my notes.");
    } finally {
      coreSession.close();
    }
    expect(coreEvents).toContainEqual(
      expect.objectContaining({
        data: { kind: "auxiliary", usage: expect.objectContaining({ inputTokens: 4 }) },
        type: "usage.recorded",
      }),
    );
  });
});
