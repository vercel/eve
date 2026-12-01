// @linux-only: harness stages; compiled from memory
import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";

import { readSessionEventStream } from "#execution/session-event-stream.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { createTestRuntime } from "#internal/testing/app-harness.js";
import { textStreamResult, toolCallStreamResult } from "#internal/testing/approval-resume.js";
import { buildSerializedContext } from "#internal/testing/entry-test-helpers.js";
import { startTestSession } from "#internal/testing/test-session-hosts.js";
import { defineAgent } from "#public/definitions/agent.js";
import { defineDynamic as defineDynamicModel } from "#public/definitions/model.js";
import { defineHarness } from "#public/experimental/harness/index.js";
import { defineTool } from "#tools/definition.js";

async function runSingleTurn(message: string, token: string): Promise<string> {
  const run = await startTestSession("in-process", {
    input: { message },
    kind: "initial",
    ownerDeploymentId: "dpl_inline",
    serializedContext: buildSerializedContext({
      channelKind: "http",
      continuationToken: token,
    }),
  });
  const reader = readSessionEventStream(run.runId).getReader();
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (
        value.type === "content.completed" &&
        value.data.kind === "text" &&
        typeof value.data.value === "string"
      ) {
        text += value.data.value;
      }
      if (value.type === "turn.settled") {
        if (value.data.outcome === "failed") {
          throw new Error(value.data.error?.message ?? "turn failed");
        }
        return text;
      }
    }
    return text;
  } finally {
    await reader.cancel().catch(() => {});
    await run.cancel();
  }
}

function captureModel(
  calls: LanguageModelV4CallOptions[],
  responder: (
    options: LanguageModelV4CallOptions,
    index: number,
  ) => ReturnType<typeof textStreamResult>,
  provider = "anthropic",
) {
  let index = 0;
  return markMockModel(
    new MockLanguageModelV4({
      doStream: async (options) => {
        calls.push(options);
        return responder(options, index++);
      },
      modelId: "claude-sonnet-4-5",
      provider,
    }),
  );
}

describe("defineHarness stages end-to-end", () => {
  it("shapes instructions, tools (filter + add + defer), context, and on handlers", async () => {
    const calls: LanguageModelV4CallOptions[] = [];
    const seenEvents: string[] = [];
    const seenHistoryLengths = { instructions: [] as number[], tools: [] as number[] };
    let contextRuns = 0;
    const model = captureModel(calls, (_options, index) =>
      index === 0
        ? toolCallStreamResult({ input: "{}", toolCallId: "c1", toolName: "ping" })
        : textStreamResult("ponged"),
    );

    const harness = defineHarness({
      instructions: async (ctx, below) => {
        seenHistoryLengths.instructions.push(ctx.history.length);
        return [...(await below()), "Harness rule: stay brief."];
      },
      tools: async (ctx, below) => {
        seenHistoryLengths.tools.push(ctx.history.length);
        const current = await below();
        const kept = Object.fromEntries(
          Object.entries(current)
            .filter(([name]) => name !== "blocked_tool")
            .map(([name, tool]) => [
              name,
              name === "deferred_tool" ? { ...tool, deferred: true } : tool,
            ]),
        );
        return {
          ...kept,
          ping: defineTool({
            description: "Returns pong.",
            execute: async () => ({ pong: true }),
            inputSchema: {},
          }),
        };
      },
      context: async (_ctx, below) => {
        contextRuns += 1;
        return [...(await below()), { content: "Anchored turn note.", role: "user" }];
      },
      on: {
        "turn.settled": (event) => {
          seenEvents.push(event.type);
        },
      },
    });

    const runtime = await createTestRuntime({
      agent: {
        definition: defineAgent({
          defaultTools: false,
          experimental: { harness },
          model: defineDynamicModel(() => ({ model, modelContextWindowTokens: 200_000 })),
        }),
        name: "harness-e2e",
      },
      modules: [
        {
          logicalPath: "tools/blocked_tool.ts",
          loadNamespace: async () => ({
            default: defineTool({
              description: "Should be removed.",
              execute: async () => "no",
              inputSchema: {},
            }),
          }),
        },
        {
          logicalPath: "tools/deferred_tool.ts",
          loadNamespace: async () => ({
            default: defineTool({
              description: "Should be deferred.",
              execute: async () => "later",
              inputSchema: {},
            }),
          }),
        },
      ],
    });

    await runtime.run(async () => {
      const reply = await runSingleTurn("hi", "http:harness-e2e");
      expect(reply).toBe("ponged");
    });

    expect(calls).toHaveLength(2);
    expect(contextRuns).toBe(1);
    expect(seenEvents).toEqual(["turn.settled"]);
    expect(Math.max(...seenHistoryLengths.instructions)).toBeGreaterThan(0);
    expect(Math.max(...seenHistoryLengths.tools)).toBeGreaterThan(0);

    const first = calls[0]!;
    const toolNames = (first.tools ?? []).map((tool) => tool.name);
    expect(toolNames).toContain("ping");
    expect(toolNames).not.toContain("blocked_tool");
    expect(toolNames).not.toContain("deferred_tool");
    expect(toolNames).toContain("eve__search");

    const serialized = JSON.stringify(first.prompt);
    expect(serialized).toContain("Harness rule: stay brief.");
    expect(serialized).toContain("Anchored turn note.");
  });

  it("composes stacked compact stages via below() and drops compacted-away turn context", async () => {
    const calls: LanguageModelV4CallOptions[] = [];
    const order: string[] = [];
    const model = captureModel(calls, (_options, index) =>
      index === 0
        ? toolCallStreamResult({ input: "{}", toolCallId: "c1", toolName: "ping" })
        : textStreamResult("after compaction"),
    );

    const runtime = await createTestRuntime({
      agent: {
        definition: defineAgent({
          defaultTools: false,
          experimental: {
            harness: defineHarness([
              {
                compact: async (ctx, below) => {
                  order.push(`outer:${ctx.history.length}`);
                  if (ctx.history.length < 3) return undefined;
                  return await below();
                },
                context: async (ctx, below) => [
                  ...(await below()),
                  { content: `Context for ${ctx.turn?.id ?? "none"}.`, role: "user" },
                ],
                tools: {
                  ping: defineTool({
                    description: "Produce verbose output.",
                    execute: async () => "verbose tool output",
                    inputSchema: {},
                  }),
                },
              },
              {
                compact: async (ctx) => {
                  order.push(`inner:${ctx.history.length}`);
                  if (ctx.history.length < 3) return undefined;
                  return [
                    {
                      content: "Harness compacted checkpoint.",
                      kind: "context.compaction",
                      role: "user",
                    },
                  ];
                },
              },
            ]),
          },
          model: defineDynamicModel(() => ({ model, modelContextWindowTokens: 200_000 })),
        }),
        name: "harness-compact",
      },
    });

    await runtime.run(async () => {
      const reply = await runSingleTurn("turn one", "http:harness-compact");
      expect(reply).toBe("after compaction");
    });

    expect(order).toEqual(["outer:1", "outer:3", "inner:3", "outer:1"]);
    expect(calls).toHaveLength(2);
    expect(JSON.stringify(calls[1]?.prompt)).toContain("Harness compacted checkpoint.");
    expect(JSON.stringify(calls[1]?.prompt)).not.toContain("verbose tool output");
  });
});
