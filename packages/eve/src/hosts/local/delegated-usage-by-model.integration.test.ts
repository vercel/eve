// @linux-only: in-process defineWorkflowTool and subagent model usage attribution integration tests
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { createInProcessEvalHarness } from "#cli/dev/in-process-eval.js";
import { createAgent } from "#embed/create-agent.js";
import { createCoreSession } from "#embed/core-session.js";
import { defineEval } from "#evals/define-eval.js";
import { defineHook } from "#public/hooks/index.js";
import type { UsageRecordedData } from "#protocol/session-events/families/usage.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { defineTool } from "#tools/definition.js";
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
  it("emits one usage.recorded event with byModel for a mixed-model workflow tool call", async () => {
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
      expect(delegated).toHaveLength(1);
      expect(delegated[0]).toEqual({
        byModel: {
          "deepseek/deepseek-v4-pro": expect.objectContaining({
            costUsd: 0.0009,
            inputTokens: 700,
            outputTokens: 150,
          }),
          "deepseek/deepseek-v4.1-flash": expect.objectContaining({
            costUsd: 0.0005,
            inputTokens: 500,
            outputTokens: 100,
          }),
        },
        kind: "model",
        owner: { callId: "call_work_1" },
        usage: expect.objectContaining({
          costUsd: expect.closeTo(0.0014, 10),
          inputTokens: 1200,
          outputTokens: 250,
        }),
      });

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
      expect(delegated).toHaveLength(1);
      expect(delegated[0]).toEqual({
        byModel: {
          "deepseek/deepseek-v4-pro": expect.objectContaining({
            costUsd: 0.0009,
            inputTokens: 700,
            outputTokens: 150,
          }),
          "deepseek/deepseek-v4.1-flash": expect.objectContaining({
            costUsd: expect.closeTo(0.001, 10),
            inputTokens: 1000,
            outputTokens: 190,
          }),
        },
        kind: "model",
        owner: { callId: "call_nested_1" },
        usage: expect.objectContaining({
          costUsd: expect.closeTo(0.0019, 10),
          inputTokens: 1700,
          outputTokens: 340,
        }),
      });

      const totalInput = parentEvents.reduce((sum, item) => sum + item.usage.inputTokens, 0);
      const totalCost = parentEvents.reduce((sum, item) => sum + (item.usage.costUsd ?? 0), 0);
      expect(totalInput).toBe(2000);
      expect(totalCost).toBeCloseTo(0.0069, 10);
    } finally {
      await harness.close();
    }
  });

  it("has no phantom spend or double charge across 4 nested mixed-model subagents", async () => {
    const childNotifications: Array<[string, number]> = [];
    const budgetReadings: number[] = [];
    interface NestedAgentSpec {
      readonly description: string;
      readonly model: ReturnType<typeof createScriptedModel>["model"];
      readonly modelContextWindowTokens: number;
      readonly name: string;
      readonly subagents?: Readonly<Record<string, NestedAgentSpec>>;
    }
    function makeAgent(
      name: string,
      child: NestedAgentSpec | null,
      amount: number,
    ): NestedAgentSpec {
      const steps = [
        ...(child
          ? [
              {
                toolCall: { id: `${child.name}-call`, input: { prompt: "go" }, name: child.name },
                usage: { inputTokens: amount, outputTokens: 1 },
              },
            ]
          : []),
        { text: `${name} done`, usage: { inputTokens: amount, outputTokens: 1 } },
      ];
      return {
        description: name,
        model: createScriptedModel(steps, { modelId: name, provider: "mock" }).model,
        modelContextWindowTokens: 128_000,
        name,
        ...(child !== null && { subagents: { [child.name]: child } }),
      };
    }

    const root = makeAgent(
      "root",
      makeAgent("child", makeAgent("grand", makeAgent("leaf", null, 50), 20), 10),
      5,
    );
    const session = createCoreSession({
      agent: {
        ...root,
        limits: {
          sessionUsage: ({ total }) => {
            budgetReadings.push(total.inputTokens);
            return total.inputTokens > 500;
          },
        },
      },
      onChildUsage: ({ childSessionId, delta }) => {
        childNotifications.push([childSessionId, delta.inputTokens]);
      },
      sessionId: "nested-4-model-root",
    });

    try {
      const res = await session.send("go");
      const total = await session.usage();
      expect(res.settledTurn?.output).toBe("root done");
      expect([
        childNotifications.reduce((sum, [, n]) => sum + n, 0),
        budgetReadings.at(-1),
        total.inputTokens,
      ]).toEqual([110, 115, 120]);
    } finally {
      await session.close();
    }
  });

  it("attributes detached late delivery and cancelled child spend with byModel through parent accounting", async () => {
    const parentEvents: UsageRecordedData[] = [];
    let notifyLateRecorded!: () => void;
    const lateRecorded = new Promise<void>((resolve) => {
      notifyLateRecorded = resolve;
    });

    const lateAgent = await createAgent({
      hooks: {
        usage: defineHook({
          events: {
            "usage.recorded": (event) => {
              parentEvents.push(event.data);
              if (event.data.kind === "delegated-late") notifyLateRecorded();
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
            toolCalls: [{ input: {}, toolCallId: "call_late_1", toolName: "serve_work" }],
          },
          { costUsd: 0.003, inputTokens: 200, outputTokens: 30, text: "served-done" },
        ],
      }),
      subagents: {
        editor: {
          description: "Late Pro editor",
          model: scriptedModel({
            modelId: "deepseek-v4-pro",
            provider: "deepseek",
            turns: [{ costUsd: 0.0009, inputTokens: 700, outputTokens: 150, text: "edited-late" }],
          }),
        },
        reader: {
          description: "Initial Flash reader",
          model: scriptedModel({
            modelId: "deepseek-v4.1-flash",
            provider: "deepseek",
            turns: [{ costUsd: 0.0005, inputTokens: 500, outputTokens: 100, text: "read-first" }],
          }),
        },
      },
      tools: {
        serve_work: defineWorkflowTool({
          description: "Replies with reader spend, then runs editor after call settlement.",
          inputSchema: z.strictObject({}),
          serve: async (receive, ctx) => {
            await receive();
            const readRes = await (await ctx.agent("reader").send("read it")).result();
            ctx.reply({ read: readRes.reply });
            await (await ctx.agent("editor").send("edit after reply")).result();
          },
        }),
      },
    });

    const harness = await createInProcessEvalHarness(lateAgent);
    try {
      const res = await harness.run(
        defineEval({
          test: async (t) => {
            const turn = (await t.send("Run serve_work")).expectOk();
            turn.messageIncludes("served-done");
            await lateRecorded;
          },
        }),
        { timeoutMs: 30_000 },
      );
      expect(res.error, `eval failed: ${res.error}`).toBeUndefined();
      expect(res.verdict).toBe("passed");

      const ownedFlash = parentEvents.filter(
        (e) => e.owner !== undefined && "callId" in e.owner && e.owner.callId === "call_late_1",
      );
      expect(ownedFlash).toHaveLength(1);
      expect(ownedFlash[0]).toEqual({
        byModel: {
          "deepseek/deepseek-v4.1-flash": expect.objectContaining({
            costUsd: 0.0005,
            inputTokens: 500,
            outputTokens: 100,
          }),
        },
        kind: "model",
        owner: { callId: "call_late_1" },
        usage: expect.objectContaining({
          costUsd: 0.0005,
          inputTokens: 500,
          outputTokens: 100,
        }),
      });

      const lateEvents = parentEvents.filter((e) => e.kind === "delegated-late");
      expect(lateEvents).toHaveLength(1);
      expect(lateEvents[0]).toEqual({
        byModel: {
          "deepseek/deepseek-v4-pro": expect.objectContaining({
            costUsd: 0.0009,
            inputTokens: 700,
            outputTokens: 150,
          }),
        },
        kind: "delegated-late",
        usage: expect.objectContaining({
          costUsd: 0.0009,
          inputTokens: 700,
          outputTokens: 150,
        }),
      });
      expect(lateEvents[0]?.owner).toBeUndefined();
    } finally {
      await harness.close();
    }

    const cancelEvents: UsageRecordedData[] = [];
    let cancelToolStarted!: () => void;
    const cancelToolStartedPromise = new Promise<void>((resolve) => {
      cancelToolStarted = resolve;
    });
    const cancelSession = createCoreSession({
      agent: {
        model: createScriptedModel(
          async (options) => {
            const promptText = JSON.stringify(options.prompt);
            if (!promptText.includes("Task ") && !promptText.includes("call_cancel_child")) {
              return {
                toolCall: {
                  id: "call_cancel_child",
                  input: { background: true, prompt: "work" },
                  name: "cancellable",
                },
                usage: { inputTokens: 100, outputTokens: 10 },
              };
            }
            if (!promptText.includes("call_do_cancel")) {
              await cancelToolStartedPromise;
              const match = /Task (\S+) started\./u.exec(promptText);
              const taskId = match?.[1] ?? "cancellable";
              return {
                toolCall: { id: "call_do_cancel", input: { taskId }, name: "eve__task_cancel" },
                usage: { inputTokens: 50, outputTokens: 5 },
              };
            }
            return { text: "cancelled child", usage: { inputTokens: 40, outputTokens: 4 } };
          },
          { modelId: "gpt-parent", provider: "openai" },
        ).model,
        modelContextWindowTokens: 128_000,
        name: "cancel-parent",
        subagents: {
          cancellable: {
            description: "Cancellable worker",
            model: createScriptedModel(
              [
                {
                  toolCall: { id: "hang_1", input: {}, name: "hang" },
                  usage: { inputTokens: 420, outputTokens: 42 },
                },
                { text: "never reached", usage: { inputTokens: 999, outputTokens: 99 } },
              ],
              { modelId: "deepseek/deepseek-v4-pro", provider: "deepseek" },
            ).model,
            modelContextWindowTokens: 128_000,
            tools: {
              hang: defineTool({
                description: "Blocks until aborted",
                execute: async (_input, ctx) => {
                  cancelToolStarted();
                  await new Promise<void>((resolve) => {
                    ctx.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
                  });
                  return "aborted";
                },
                inputSchema: z.strictObject({}),
              }),
            },
          },
        },
      },
      onEvent: (publication) => {
        if (!Array.isArray(publication)) return;
        for (const event of publication) {
          if (event.type === "usage.recorded") cancelEvents.push(event.data);
        }
      },
      sessionId: "cancel-child-parent",
    });

    try {
      const res = await cancelSession.send("start and cancel");
      expect(res.settledTurn?.output).toBe("cancelled child");

      const attributedCancel = cancelEvents.filter(
        (e) => e.byModel !== undefined && "deepseek/deepseek-v4-pro" in e.byModel,
      );
      expect(attributedCancel).toHaveLength(1);
      expect(attributedCancel[0]?.byModel?.["deepseek/deepseek-v4-pro"]).toMatchObject({
        inputTokens: 420,
        outputTokens: 42,
      });
      const total = await cancelSession.usage();
      expect(total.inputTokens).toBe(100 + 50 + 40 + 420);
    } finally {
      await cancelSession.close();
    }
  });
});
