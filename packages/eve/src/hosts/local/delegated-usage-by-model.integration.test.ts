// @linux-only: in-process defineWorkflowTool and subagent model usage attribution integration tests
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { createInProcessEvalHarness } from "#cli/dev/in-process-eval.js";
import { createAgent } from "#embed/create-agent.js";
import { defineEval } from "#evals/define-eval.js";
import { defineHook } from "#public/hooks/index.js";
import type { UsageRecordedData } from "#protocol/session-events/families/usage.js";
import { defineWorkflowTool } from "#tools/workflow-definition.js";

const USAGE_ZERO = {
  inputTokens: { cacheRead: 0, cacheWrite: 0, noCache: 0, total: 0 },
  outputTokens: { reasoning: 0, text: 0, total: 0 },
};

function scriptedModel(input: {
  readonly modelId: string;
  readonly provider?: string;
  readonly turns: readonly {
    readonly costUsd?: number;
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly text?: string;
    readonly toolCalls?: readonly {
      readonly input: Record<string, unknown>;
      readonly toolCallId: string;
      readonly toolName: string;
    }[];
  }[];
}) {
  let index = 0;
  return new MockLanguageModelV4({
    doStream: async () => {
      const turn = input.turns[Math.min(index, input.turns.length - 1)]!;
      index += 1;
      const parts: Array<
        | { readonly id: string; readonly type: "text-start" }
        | { readonly delta: string; readonly id: string; readonly type: "text-delta" }
        | { readonly id: string; readonly type: "text-end" }
        | {
            readonly input: string;
            readonly toolCallId: string;
            readonly toolName: string;
            readonly type: "tool-call";
          }
        | {
            readonly finishReason: {
              readonly raw: string;
              readonly unified: "stop" | "tool-calls";
            };
            readonly providerMetadata?: { readonly gateway: { readonly cost: string } };
            readonly type: "finish";
            readonly usage: typeof USAGE_ZERO;
          }
      > = [];
      for (const call of turn.toolCalls ?? []) {
        parts.push({
          input: JSON.stringify(call.input),
          toolCallId: call.toolCallId,
          toolName: call.toolName,
          type: "tool-call",
        });
      }
      if (turn.text !== undefined) {
        parts.push(
          { id: "t1", type: "text-start" },
          { delta: turn.text, id: "t1", type: "text-delta" },
          { id: "t1", type: "text-end" },
        );
      }
      parts.push({
        finishReason: {
          raw: (turn.toolCalls?.length ?? 0) > 0 ? "tool_calls" : "stop",
          unified: (turn.toolCalls?.length ?? 0) > 0 ? "tool-calls" : "stop",
        },
        ...(turn.costUsd !== undefined && {
          providerMetadata: { gateway: { cost: String(turn.costUsd) } },
        }),
        type: "finish",
        usage: {
          inputTokens: {
            cacheRead: 0,
            cacheWrite: 0,
            noCache: turn.inputTokens,
            total: turn.inputTokens,
          },
          outputTokens: {
            reasoning: 0,
            text: turn.outputTokens,
            total: turn.outputTokens,
          },
        },
      });
      return {
        stream: new ReadableStream({
          start(controller) {
            for (const part of parts) controller.enqueue(part);
            controller.close();
          },
        }),
      };
    },
    modelId: input.modelId,
    provider: input.provider ?? "deepseek",
  });
}

describe("delegated per-model usage attribution", () => {
  it("emits one usage.recorded event per child model for a mixed-model workflow tool call", async () => {
    const parentEvents: UsageRecordedData[] = [];
    const agent = await createAgent({
      hooks: {
        usage: defineHook({
          events: {
            "usage.recorded": (event) => {
              parentEvents.push(event.data);
            },
          },
        }),
      },
      model: scriptedModel({
        modelId: "gpt-6.3-astra",
        provider: "openai",
        turns: [
          {
            costUsd: 0.002,
            inputTokens: 100,
            outputTokens: 20,
            toolCalls: [{ input: {}, toolCallId: "call_work_1", toolName: "work" }],
          },
          { costUsd: 0.003, inputTokens: 200, outputTokens: 30, text: "done" },
        ],
      }),
      subagents: {
        editor: {
          description: "Pro editor",
          model: scriptedModel({
            modelId: "deepseek-v4-pro",
            provider: "deepseek",
            turns: [{ costUsd: 0.0009, inputTokens: 700, outputTokens: 150, text: "edited" }],
          }),
        },
        reader: {
          description: "Flash reader",
          model: scriptedModel({
            modelId: "deepseek-v4.1-flash",
            provider: "deepseek",
            turns: [{ costUsd: 0.0005, inputTokens: 500, outputTokens: 100, text: "read" }],
          }),
        },
      },
      tools: {
        work: defineWorkflowTool({
          description: "Delegates to both reader and editor under one callId.",
          execute: async (_input, ctx) => {
            const readRes = await (await ctx.agent("reader").send("read it")).result();
            const editRes = await (await ctx.agent("editor").send("edit it")).result();
            return { edit: editRes.reply, read: readRes.reply };
          },
          inputSchema: z.strictObject({}),
        }),
      },
    });

    const harness = await createInProcessEvalHarness(agent);
    try {
      const res = await harness.run(
        defineEval({
          test: async (t) => {
            const turn = (await t.send("Run work")).expectOk();
            turn.messageIncludes("done");
          },
        }),
        { timeoutMs: 30_000 },
      );
      expect(res.error, `eval failed: ${res.error}`).toBeUndefined();
      expect(res.verdict).toBe("passed");

      const delegated = parentEvents.filter(
        (data) =>
          data.owner !== undefined && "callId" in data.owner && data.owner.callId === "call_work_1",
      );
      expect(delegated).toHaveLength(2);
      expect(delegated).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "model",
            modelId: "deepseek/deepseek-v4.1-flash",
            owner: { callId: "call_work_1" },
            usage: expect.objectContaining({
              costUsd: 0.0005,
              inputTokens: 500,
              outputTokens: 100,
            }),
          }),
          expect.objectContaining({
            kind: "model",
            modelId: "deepseek/deepseek-v4-pro",
            owner: { callId: "call_work_1" },
            usage: expect.objectContaining({
              costUsd: 0.0009,
              inputTokens: 700,
              outputTokens: 150,
            }),
          }),
        ]),
      );

      const delegatedInput = delegated.reduce((sum, item) => sum + item.usage.inputTokens, 0);
      const delegatedCost = delegated.reduce((sum, item) => sum + (item.usage.costUsd ?? 0), 0);
      expect(delegatedInput).toBe(1200);
      expect(delegatedCost).toBeCloseTo(0.0014, 10);

      const totalInput = parentEvents.reduce((sum, item) => sum + item.usage.inputTokens, 0);
      const totalCost = parentEvents.reduce((sum, item) => sum + (item.usage.costUsd ?? 0), 0);
      expect(totalInput).toBe(1500);
      expect(totalCost).toBeCloseTo(0.0064, 10);
    } finally {
      await harness.close();
    }
  });

  it("preserves per-model usage across multi-turn children and nested grandchildren without double counting", async () => {
    const parentEvents: UsageRecordedData[] = [];
    const agent = await createAgent({
      hooks: {
        usage: defineHook({
          events: {
            "usage.recorded": (event) => {
              parentEvents.push(event.data);
            },
          },
        }),
      },
      model: scriptedModel({
        modelId: "gpt-6.3-astra",
        provider: "openai",
        turns: [
          {
            costUsd: 0.002,
            inputTokens: 100,
            outputTokens: 20,
            toolCalls: [{ input: {}, toolCallId: "call_nested_1", toolName: "orchestrate" }],
          },
          { costUsd: 0.003, inputTokens: 200, outputTokens: 30, text: "nested-done" },
        ],
      }),
      subagents: {
        coordinator: {
          description: "Multi-turn child that delegates to a grandchild",
          model: scriptedModel({
            modelId: "deepseek-v4.1-flash",
            provider: "deepseek",
            turns: [
              { costUsd: 0.0005, inputTokens: 500, outputTokens: 100, text: "turn-1-ok" },
              {
                costUsd: 0.0003,
                inputTokens: 300,
                outputTokens: 50,
                toolCalls: [{ input: {}, toolCallId: "gc_call_1", toolName: "run_grandchild" }],
              },
              { costUsd: 0.0002, inputTokens: 200, outputTokens: 40, text: "turn-2-ok" },
            ],
          }),
          subagents: {
            specialist: {
              description: "Nested Pro grandchild",
              model: scriptedModel({
                modelId: "deepseek-v4-pro",
                provider: "deepseek",
                turns: [{ costUsd: 0.0009, inputTokens: 700, outputTokens: 150, text: "gc-ok" }],
              }),
            },
          },
          tools: {
            run_grandchild: defineWorkflowTool({
              description: "Calls nested specialist grandchild.",
              execute: async (_input, ctx) => {
                const res = await (await ctx.agent("specialist").send("analyze")).result();
                return { reply: res.reply };
              },
              inputSchema: z.strictObject({}),
            }),
          },
        },
      },
      tools: {
        orchestrate: defineWorkflowTool({
          description: "Sends two turns to coordinator, second turn calls specialist grandchild.",
          execute: async (_input, ctx) => {
            const child = ctx.agent("coordinator");
            const first = await (await child.send("step 1")).result();
            const second = await (await child.send("step 2")).result();
            return { first: first.reply, second: second.reply };
          },
          inputSchema: z.strictObject({}),
        }),
      },
    });

    const harness = await createInProcessEvalHarness(agent);
    try {
      const res = await harness.run(
        defineEval({
          test: async (t) => {
            const turn = (await t.send("Run nested")).expectOk();
            turn.messageIncludes("nested-done");
          },
        }),
        { timeoutMs: 30_000 },
      );
      expect(res.error, `eval failed: ${res.error}`).toBeUndefined();
      expect(res.verdict).toBe("passed");

      const delegated = parentEvents.filter(
        (data) =>
          data.owner !== undefined &&
          "callId" in data.owner &&
          data.owner.callId === "call_nested_1",
      );
      expect(delegated).toHaveLength(2);
      expect(delegated).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "model",
            modelId: "deepseek/deepseek-v4.1-flash",
            owner: { callId: "call_nested_1" },
            usage: expect.objectContaining({
              costUsd: 0.001,
              inputTokens: 1000,
              outputTokens: 190,
            }),
          }),
          expect.objectContaining({
            kind: "model",
            modelId: "deepseek/deepseek-v4-pro",
            owner: { callId: "call_nested_1" },
            usage: expect.objectContaining({
              costUsd: 0.0009,
              inputTokens: 700,
              outputTokens: 150,
            }),
          }),
        ]),
      );

      const totalInput = parentEvents.reduce((sum, item) => sum + item.usage.inputTokens, 0);
      const totalCost = parentEvents.reduce((sum, item) => sum + (item.usage.costUsd ?? 0), 0);
      expect(totalInput).toBe(2000);
      expect(totalCost).toBeCloseTo(0.0069, 10);
    } finally {
      await harness.close();
    }
  });
});
