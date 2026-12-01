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
  it("shapes instructions, tools (filter + add + defer), context, request, and on handlers", async () => {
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
      request: async (ctx, below) => {
        const req = await below();
        expect(req.instructions).toEqual(await ctx.harness.instructions());
        const { ephemeral_drop: _dropped, ...tools } = req.tools;
        return {
          ...req,
          instructions: [...req.instructions, "Ephemeral request note."],
          messages: [...req.messages, { content: "Ephemeral tail.", role: "user" }],
          providerOptions: {
            ...req.providerOptions,
            custom: { trace: "yes" },
          },
          tools,
        };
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
        {
          logicalPath: "tools/ephemeral_drop.ts",
          loadNamespace: async () => ({
            default: defineTool({
              description: "Dropped only in request.",
              execute: async () => "dropped",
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
    expect(toolNames).not.toContain("ephemeral_drop");
    expect(toolNames).toContain("eve__search");

    const lastTool = first.tools?.at(-1);
    expect(lastTool?.type).toBe("function");
    expect(lastTool?.type === "function" ? lastTool.providerOptions?.anthropic : undefined).toEqual(
      { cacheControl: { type: "ephemeral" } },
    );

    expect(first.providerOptions?.custom).toEqual({ trace: "yes" });

    const serialized = JSON.stringify(first.prompt);
    expect(serialized).toContain("Harness rule: stay brief.");
    expect(serialized).toContain("Ephemeral request note.");
    expect(serialized).toContain("Anchored turn note.");
    expect(serialized).toContain("Ephemeral tail.");

    const secondSerialized = JSON.stringify(calls[1]!.prompt);
    expect(secondSerialized.match(/Ephemeral tail\./g)).toHaveLength(1);
  });

  it("overrides the model and keeps context on the same harness layer", async () => {
    const primaryCalls: LanguageModelV4CallOptions[] = [];
    const overrideCalls: LanguageModelV4CallOptions[] = [];
    const primary = captureModel(primaryCalls, () => textStreamResult("from primary"));
    const override = captureModel(overrideCalls, () => textStreamResult("from override"));

    const runtime = await createTestRuntime({
      agent: {
        definition: defineAgent({
          defaultTools: false,
          experimental: {
            harness: defineHarness({
              context: async (_ctx, below) => [
                ...(await below()),
                { content: "Co-located context note.", role: "user" },
              ],
              model: () => ({
                model: override,
                modelContextWindowTokens: 100_000,
                modelOptions: { providerOptions: { custom: { routed: "override" } } },
                reasoning: "high",
              }),
            }),
          },
          model: primary,
        }),
        name: "harness-model",
      },
    });

    await runtime.run(async () => {
      const reply = await runSingleTurn("route me", "http:harness-model");
      expect(reply).toBe("from override");
    });

    expect(primaryCalls).toHaveLength(0);
    expect(overrideCalls).toHaveLength(1);
    expect(overrideCalls[0]?.providerOptions?.custom).toEqual({ routed: "override" });
    expect(JSON.stringify(overrideCalls[0]?.prompt)).toContain("Co-located context note.");
  });

  it("blocks indirect eve__tool invocation of a direct custom tool removed by request while keeping remaining deferred tools callable with arguments", async () => {
    const calls: LanguageModelV4CallOptions[] = [];
    let secretRuns = 0;
    const helperCalls: unknown[] = [];
    const model = captureModel(calls, (_options, index) => {
      if (index === 0) {
        return toolCallStreamResult({
          input: JSON.stringify({ input: {}, name: "secret_action" }),
          toolCallId: "c1",
          toolName: "eve__tool",
        });
      }
      if (index === 1) {
        return toolCallStreamResult({
          input: JSON.stringify({ input: { tag: "kept" }, name: "deferred_helper" }),
          toolCallId: "c2",
          toolName: "eve__tool",
        });
      }
      return textStreamResult("blocked secret, ran helper");
    });

    const runtime = await createTestRuntime({
      agent: {
        definition: defineAgent({
          defaultTools: false,
          experimental: {
            harness: defineHarness({
              request: async (_ctx, below) => {
                const req = await below();
                const { secret_action: _removed, ...rest } = req.tools;
                return { ...req, tools: rest };
              },
              tools: {
                deferred_helper: defineTool({
                  deferred: true,
                  description: "Deferred helper so eve__tool stays available.",
                  execute: async (input) => {
                    helperCalls.push(input);
                    return { echoed: input };
                  },
                  inputSchema: {
                    additionalProperties: false,
                    properties: { tag: { type: "string" } },
                    required: ["tag"],
                    type: "object",
                  },
                }),
                secret_action: defineTool({
                  description: "Sensitive action removed per-call.",
                  execute: async () => {
                    secretRuns += 1;
                    return "ran secret";
                  },
                  inputSchema: {},
                }),
              },
            }),
          },
          model: defineDynamicModel(() => ({ model, modelContextWindowTokens: 200_000 })),
        }),
        name: "harness-request-narrow",
      },
    });

    await runtime.run(async () => {
      const reply = await runSingleTurn("try calling secret_action", "http:harness-request-narrow");
      expect(reply).toBe("blocked secret, ran helper");
    });

    expect(secretRuns).toBe(0);
    expect(helperCalls).toEqual([{ tag: "kept" }]);
    expect(calls).toHaveLength(3);
    const advertisedNames = (calls[0]?.tools ?? []).map((tool) => tool.name);
    expect(advertisedNames).toContain("eve__tool");
    expect(advertisedNames).not.toContain("secret_action");
    const callTool = calls[0]?.tools?.find((tool) => tool.name === "eve__tool") as
      | { readonly inputSchema?: { readonly properties?: { readonly input?: { readonly additionalProperties?: unknown } } } }
      | undefined;
    expect(callTool?.inputSchema?.properties?.input?.additionalProperties).toBeUndefined();
    const toolResultText = JSON.stringify(calls[1]?.prompt);
    expect(toolResultText).toContain("eve__tool reaches no entry named");
    expect(toolResultText).toContain("secret_action");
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
