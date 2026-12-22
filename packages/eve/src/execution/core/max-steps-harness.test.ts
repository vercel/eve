import { defineBuiltinDurableTool } from "#hosts/fenced/durable-tools.js";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { createCoreSession, memory } from "#embed/core-session.js";
import { createMaxStepsHarness } from "#execution/core/max-steps-harness.js";
import { defineHarness } from "#shared/harness-definition.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { defineTool } from "#tools/definition.js";

const tickTool = defineTool({
  description: "Advance one step.",
  execute: async () => ({ ok: true }),
  inputSchema: z.object({}),
});

function loopingModel(maxToolCalls: number) {
  let calls = 0;
  return createScriptedModel(() => {
    calls += 1;
    if (calls <= maxToolCalls) {
      return { toolCalls: [{ id: `t-${calls}`, input: {}, name: "tick" }] };
    }
    return "Wrapped up cleanly.";
  }).model;
}

async function readSettledTurn(session: ReturnType<typeof createCoreSession>) {
  for await (const event of session.stream({ follow: false })) {
    if (event.type === "turn.settled") return event.data;
  }
  return undefined;
}

describe("createMaxStepsHarness", () => {
  it("fails with TURN_STEP_LIMIT when limit is exceeded (default onExceed: fail)", async () => {
    const session = createCoreSession({
      agent: {
        defaultTools: false,
        harness: { replace: createMaxStepsHarness(2) },
        instructions: "Tick.",
        model: loopingModel(5),
        modelContextWindowTokens: 128_000,
        tools: { tick: tickTool },
      },
      sessionId: "max-steps-fail",
      storage: memory(),
    });
    try {
      await session.send("Run.");
      const settled = await readSettledTurn(session);
      expect(settled?.outcome).toBe("failed");
      expect(settled?.error?.code).toBe("TURN_STEP_LIMIT");
    } finally {
      await session.close();
    }
  });

  it("cancels the turn when onExceed is cancel", async () => {
    const session = createCoreSession({
      agent: {
        defaultTools: false,
        harness: { replace: createMaxStepsHarness(2, { onExceed: "cancel" }) },
        instructions: "Tick.",
        model: loopingModel(5),
        modelContextWindowTokens: 128_000,
        tools: { tick: tickTool },
      },
      sessionId: "max-steps-cancel",
      storage: memory(),
    });
    try {
      await session.send("Run.");
      const settled = await readSettledTurn(session);
      expect(settled?.outcome).toBe("cancelled");
    } finally {
      await session.close();
    }
  });

  it("hides tools and announces wrap-up for one final response when onExceed is wrapUp", async () => {
    const seenToolCounts: number[] = [];
    const scripted = createScriptedModel((req) => {
      const count = req.tools?.length ?? 0;
      seenToolCounts.push(count);
      if (count > 0) {
        return { toolCalls: [{ id: `w-${seenToolCounts.length}`, input: {}, name: "tick" }] };
      }
      return "Final wrap-up summary.";
    });
    const session = createCoreSession({
      agent: {
        defaultTools: false,
        harness: { replace: createMaxStepsHarness(2, { onExceed: "wrapUp" }) },
        instructions: "Tick.",
        model: scripted.model,
        modelContextWindowTokens: 128_000,
        tools: { tick: tickTool },
      },
      sessionId: "max-steps-wrapup",
      storage: memory(),
    });
    try {
      const outcome = await session.send("Run.");
      const settled = await readSettledTurn(session);
      expect(settled?.outcome).toBe("completed");
      expect(outcome.settledTurn?.output).toBe("Final wrap-up summary.");
      expect(seenToolCounts).toEqual([1, 1, 0]);
    } finally {
      await session.close();
    }
  });

  it("supports dynamic per-turn limits derived from ctx.turn.metadata", async () => {
    const session = createCoreSession({
      agent: {
        defaultTools: false,
        harness: {
          replace: createMaxStepsHarness((ctx) => {
            const custom = ctx.turn?.metadata?.maxSteps;
            return typeof custom === "number" ? custom : 50;
          }),
        },
        instructions: "Tick.",
        model: loopingModel(5),
        modelContextWindowTokens: 128_000,
        tools: { tick: tickTool },
      },
      sessionId: "max-steps-dynamic",
      storage: memory(),
    });
    try {
      await session.send("Run.", { metadata: { maxSteps: 1 } });
      const settled = await readSettledTurn(session);
      expect(settled?.outcome).toBe("failed");
      expect(settled?.error?.code).toBe("TURN_STEP_LIMIT");
    } finally {
      await session.close();
    }
  });

  it("does not double-count steps when composed additively on top of defaultCoreHarness", async () => {
    let calls = 0;
    const model = createScriptedModel(() => {
      calls += 1;
      return { toolCalls: [{ id: `c-${calls}`, input: {}, name: "tick" }] };
    }).model;
    const session = createCoreSession({
      agent: {
        defaultTools: false,
        harness: createMaxStepsHarness(3),
        instructions: "Tick.",
        model,
        modelContextWindowTokens: 128_000,
        tools: { tick: tickTool },
      },
      sessionId: "max-steps-composed",
      storage: memory(),
    });
    try {
      await session.send("Run.");
      const settled = await readSettledTurn(session);
      expect(settled?.outcome).toBe("failed");
      expect(settled?.error?.code).toBe("TURN_STEP_LIMIT");
      expect(calls).toBe(3);
    } finally {
      await session.close();
    }
  });

  it("enforces replacement step limit on durable tool continuation loops (vercel/eve/1297)", async () => {
    let wakeAt = 1_000;
    const looper = defineBuiltinDurableTool<Record<string, never>>({
      description: "Loops via ctx.sleep continuations.",
      inputSchema: { additionalProperties: false, properties: {}, type: "object" },
      run: async (_input, ctx) => {
        for (let i = 0; i < 10; i += 1) {
          await ctx.sleep(1);
        }
        return { done: true };
      },
    });
    const model = createScriptedModel([
      { toolCalls: [{ id: "d-1", input: {}, name: "looper" }] },
      "After durable tool.",
    ]).model;
    const session = createCoreSession({
      agent: {
        defaultTools: false,
        harness: { replace: createMaxStepsHarness(3) },
        instructions: "Loop.",
        model,
        modelContextWindowTokens: 128_000,
        tools: { looper },
      },
      now: () => wakeAt,
      sessionId: "max-steps-durable-loop",
      storage: memory(),
    });
    try {
      await session.send("Go");
      for (let i = 0; i < 6; i += 1) {
        wakeAt += 2_000;
        const woke = await session.wake();
        if (woke?.settledTurn !== undefined) break;
      }
      let settledData = "";
      for await (const ev of session.stream({ follow: false })) {
        if (ev.type === "call.settled" && ev.data.callId === "d-1") {
          settledData = JSON.stringify(ev.data);
        }
      }
      expect(settledData).toContain("3-step limit");
    } finally {
      await session.close();
    }
  });

  it("enforces a 200-step default limit via defaultMaxStepsHarness", async () => {
    const session = createCoreSession({
      agent: {
        defaultTools: false,
        instructions: "Tick.",
        model: loopingModel(250),
        modelContextWindowTokens: 128_000,
        tools: { tick: tickTool },
      },
      sessionId: "max-steps-default",
      storage: memory(),
    });
    try {
      await session.send("Run.");
      const settled = await readSettledTurn(session);
      expect(settled?.outcome).toBe("failed");
      expect(settled?.error?.code).toBe("TURN_STEP_LIMIT");
      expect(settled?.error?.message).toBe("The turn ran 200 steps without settling.");
    } finally {
      await session.close();
    }
  });

  it("does not double-count harness { call } actions when resuming with reason: call", async () => {
    let modelCalls = 0;
    let checkCalls = 0;
    const checkTool = defineTool({
      description: "Verify output.",
      execute: async () => {
        checkCalls += 1;
        return { ok: true, checkCalls };
      },
      inputSchema: z.object({}),
    });
    const model = createScriptedModel(() => {
      modelCalls += 1;
      return `Draft ${modelCalls}`;
    }).model;
    const verifier = defineHarness({
      next: async (ctx, below) => {
        if (ctx.reason === "model" && checkCalls < 2) {
          return { call: [{ input: {}, tool: "check" }] };
        }
        return below();
      },
    });
    const session = createCoreSession({
      agent: {
        defaultTools: false,
        harness: { replace: defineHarness({ use: [createMaxStepsHarness(3), verifier] }) },
        instructions: "Write.",
        model,
        modelContextWindowTokens: 128_000,
        tools: { check: checkTool },
      },
      sessionId: "max-steps-harness-call-no-double-count",
      storage: memory(),
    });
    try {
      const outcome = await session.send("Run.");
      const settled = await readSettledTurn(session);
      expect(settled?.outcome).toBe("completed");
      expect(outcome.settledTurn?.output).toBe("Draft 3");
      expect(checkCalls).toBe(2);
      expect(modelCalls).toBe(3);
    } finally {
      await session.close();
    }
  });

  it("counts chained harness { call } steps on reason: call against the step limit", async () => {
    let checkCalls = 0;
    const checkTool = defineTool({
      description: "Looping harness tool.",
      execute: async () => {
        checkCalls += 1;
        return { checkCalls };
      },
      inputSchema: z.object({}),
    });
    const looper = defineHarness({
      next: async (ctx, below) => {
        if (ctx.reason === "model" || ctx.reason === "call") {
          return { call: [{ input: {}, tool: "check" }] };
        }
        return below();
      },
    });
    const session = createCoreSession({
      agent: {
        defaultTools: false,
        harness: { replace: defineHarness({ use: [createMaxStepsHarness(3), looper] }) },
        instructions: "Write.",
        model: createScriptedModel(["Draft"]).model,
        modelContextWindowTokens: 128_000,
        tools: { check: checkTool },
      },
      sessionId: "max-steps-chained-harness-calls",
      storage: memory(),
    });
    try {
      await session.send("Run.");
      const settled = await readSettledTurn(session);
      expect(settled?.outcome).toBe("failed");
      expect(settled?.error?.code).toBe("TURN_STEP_LIMIT");
      expect(checkCalls).toBe(2);
    } finally {
      await session.close();
    }
  });

  it("lets an outer createMaxStepsHarness override a tighter inner limit and preserve its underlying action", async () => {
    let modelCalls = 0;
    let checkCalls = 0;
    const checkTool = defineTool({
      description: "Run once after model.",
      execute: async () => {
        checkCalls += 1;
        return { checkCalls };
      },
      inputSchema: z.object({}),
    });
    const model = createScriptedModel(() => {
      modelCalls += 1;
      if (modelCalls <= 3) {
        return { toolCalls: [{ id: `o-${modelCalls}`, input: {}, name: "tick" }] };
      }
      return "Done after outer override.";
    }).model;
    const verifier = defineHarness({
      next: async (ctx, below) => {
        if (ctx.reason === "model" && modelCalls === 2 && checkCalls === 0) {
          return { call: [{ input: {}, tool: "check" }] };
        }
        return below();
      },
    });
    const session = createCoreSession({
      agent: {
        defaultTools: false,
        harness: {
          replace: defineHarness({
            use: [createMaxStepsHarness(5), createMaxStepsHarness(2), verifier],
          }),
        },
        instructions: "Tick.",
        model,
        modelContextWindowTokens: 128_000,
        tools: { check: checkTool, tick: tickTool },
      },
      sessionId: "max-steps-outer-override",
      storage: memory(),
    });
    try {
      const outcome = await session.send("Run.");
      const settled = await readSettledTurn(session);
      expect(settled?.outcome).toBe("completed");
      expect(outcome.settledTurn?.output).toBe("Done after outer override.");
      expect(checkCalls).toBe(1);
      expect(modelCalls).toBe(4);
    } finally {
      await session.close();
    }
  });
});
