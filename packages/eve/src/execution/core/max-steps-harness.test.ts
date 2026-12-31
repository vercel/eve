import { defineResumableTool } from "#hosts/fenced/durable-tools.js";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { activeAlsContext } from "#context/container.js";
import { createCoreSession, memory } from "#embed/core-session.js";
import {
  createMaxStepsHarness,
  defaultMaxStepsHarness,
  enforceDurableContinuationStepLimit,
} from "#execution/core/max-steps-harness.js";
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
      expect(settled?.error?.message).toBe("The turn ran 2 steps without settling.");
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
    const looper = defineResumableTool<
      Record<string, never>,
      { readonly i: number },
      { readonly done: boolean }
    >({
      description: "Loops via sleep continuations.",
      inputSchema: { additionalProperties: false, properties: {}, type: "object" },
      resume: (state, _event, ctx) =>
        state.i < 10
          ? { state: { i: state.i + 1 }, wait: { wakeAt: ctx.now() + 1 } }
          : { done: { done: true } },
      start: (_input, ctx) => ({ state: { i: 1 }, wait: { wakeAt: ctx.now() + 1 } }),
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

  it("does not enforce a per-turn step limit by default, and configures 200 steps when defaultMaxStepsHarness is mounted", async () => {
    let defaultLimitAt51: string | undefined = "unset";
    let defaultLimitAt201: string | undefined = "unset";
    const probeDefault = defineTool({
      description: "Inspect active step limit.",
      execute: async () => {
        const ctx = activeAlsContext();
        if (ctx) {
          defaultLimitAt51 = enforceDurableContinuationStepLimit(ctx, 51);
          defaultLimitAt201 = enforceDurableContinuationStepLimit(ctx, 201);
        }
        return { ok: true };
      },
      inputSchema: z.object({}),
    });

    const uncapped = createCoreSession({
      agent: {
        defaultTools: false,
        instructions: "Tick.",
        model: loopingModel(5),
        modelContextWindowTokens: 128_000,
        tools: { tick: probeDefault },
      },
      sessionId: "max-steps-uncapped-default",
      storage: memory(),
    });
    try {
      const outcome = await uncapped.send("Run.");
      const settled = await readSettledTurn(uncapped);
      expect(settled?.outcome).toBe("completed");
      expect(outcome.settledTurn?.output).toBe("Wrapped up cleanly.");
      expect(defaultLimitAt51).toBeUndefined();
      expect(defaultLimitAt201).toBeUndefined();
    } finally {
      await uncapped.close();
    }

    let mountedLimitAt200: string | undefined = "unset";
    let mountedLimitAt201: string | undefined = "unset";
    const probeMounted = defineTool({
      description: "Inspect active step limit.",
      execute: async () => {
        const ctx = activeAlsContext();
        if (ctx) {
          mountedLimitAt200 = enforceDurableContinuationStepLimit(ctx, 200);
          mountedLimitAt201 = enforceDurableContinuationStepLimit(ctx, 201);
        }
        return { ok: true };
      },
      inputSchema: z.object({}),
    });

    const capped = createCoreSession({
      agent: {
        defaultTools: false,
        harness: defaultMaxStepsHarness,
        instructions: "Tick.",
        model: loopingModel(2),
        modelContextWindowTokens: 128_000,
        tools: { tick: probeMounted },
      },
      sessionId: "max-steps-default",
      storage: memory(),
    });
    try {
      const outcome = await capped.send("Run.");
      const settled = await readSettledTurn(capped);
      expect(settled?.outcome).toBe("completed");
      expect(outcome.settledTurn?.output).toBe("Wrapped up cleanly.");
      expect(mountedLimitAt200).toBeUndefined();
      expect(mountedLimitAt201).toBe("Durable tool exceeded the 200-step limit.");
    } finally {
      await capped.close();
    }
  });

  it("does not double-count harness { call } actions when resuming with reason: call (replace and additive)", async () => {
    for (const additive of [false, true]) {
      let modelCalls = 0;
      let checkCalls = 0;
      const checkTool = defineTool({
        description: "Verify output.",
        execute: async () => ({ checkCalls: (checkCalls += 1) }),
        inputSchema: z.object({}),
      });
      const verifier = defineHarness({
        next: async (ctx, below) => {
          const action = await below();
          if (ctx.reason === "model" && checkCalls < 2) {
            return { call: [{ input: {}, tool: "check" }] };
          }
          return action;
        },
      });
      const combined = defineHarness({
        use: additive
          ? [createMaxStepsHarness(3), verifier, defaultMaxStepsHarness]
          : [createMaxStepsHarness(3), verifier],
      });
      const session = createCoreSession({
        agent: {
          defaultTools: false,
          harness: additive ? combined : { replace: combined },
          instructions: "Write.",
          model: createScriptedModel(() => `Draft ${(modelCalls += 1)}`).model,
          modelContextWindowTokens: 128_000,
          tools: { check: checkTool },
        },
        sessionId: `max-steps-harness-call-${additive ? "additive" : "replace"}`,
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
    }
  });

  it("counts chained harness { call } steps on reason: call against the step limit (replace and additive)", async () => {
    for (const additive of [false, true]) {
      let checkCalls = 0;
      const checkTool = defineTool({
        description: "Looping harness tool.",
        execute: async () => ({ checkCalls: (checkCalls += 1) }),
        inputSchema: z.object({}),
      });
      const looper = defineHarness({
        next: async (ctx, below) => {
          const action = await below();
          return ctx.reason === "model" || ctx.reason === "call"
            ? { call: [{ input: {}, tool: "check" }] }
            : action;
        },
      });
      const combined = defineHarness({
        use: additive
          ? [createMaxStepsHarness(3), looper, defaultMaxStepsHarness]
          : [createMaxStepsHarness(3), looper],
      });
      const session = createCoreSession({
        agent: {
          defaultTools: false,
          harness: additive ? combined : { replace: combined },
          instructions: "Write.",
          model: createScriptedModel(["Draft"]).model,
          modelContextWindowTokens: 128_000,
          tools: { check: checkTool },
        },
        sessionId: `max-steps-chained-calls-${additive ? "additive" : "replace"}`,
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
    }
  });

  it("lets an outer createMaxStepsHarness override a tighter inner limit and preserve its underlying action", async () => {
    let modelCalls = 0;
    let checkCalls = 0;
    const checkTool = defineTool({
      description: "Run once after model.",
      execute: async () => ({ checkCalls: (checkCalls += 1) }),
      inputSchema: z.object({}),
    });
    const verifier = defineHarness({
      next: async (ctx, below) =>
        ctx.reason === "model" && modelCalls === 2 && checkCalls === 0
          ? { call: [{ input: {}, tool: "check" }] }
          : below(),
    });
    const session = createCoreSession({
      agent: {
        defaultTools: false,
        harness: {
          replace: defineHarness({
            use: [
              createMaxStepsHarness(5),
              createMaxStepsHarness(2, { onExceed: "wrapUp" }),
              createMaxStepsHarness(2),
              verifier,
            ],
          }),
        },
        instructions: "Tick.",
        model: createScriptedModel(() =>
          (modelCalls += 1) <= 3
            ? { toolCalls: [{ id: `o-${modelCalls}`, input: {}, name: "tick" }] }
            : "Done after outer override.",
        ).model,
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

  it("does not reset the durable step counter when an outer layer continues a provisional settle", async () => {
    let modelCalls = 0;
    const outerContinuation = defineHarness({
      next: async (ctx, below) => {
        const action = await below();
        return ctx.reason === "model" && action.settle !== undefined
          ? { model: { message: "Continue." } }
          : action;
      },
    });
    const model = createScriptedModel(() => {
      modelCalls += 1;
      return modelCalls % 2 === 1
        ? { toolCalls: [{ id: `s-${modelCalls}`, input: {}, name: "tick" }] }
        : "Provisional partial answer.";
    }).model;
    const session = createCoreSession({
      agent: {
        defaultTools: false,
        harness: {
          replace: defineHarness({ use: [outerContinuation, createMaxStepsHarness(2)] }),
        },
        instructions: "Tick.",
        model,
        modelContextWindowTokens: 128_000,
        tools: { tick: tickTool },
      },
      sessionId: "max-steps-provisional-settle-preserved",
      storage: memory(),
    });
    try {
      await session.send("Run.");
      const settled = await readSettledTurn(session);
      expect(settled?.outcome).toBe("failed");
      expect(settled?.error?.code).toBe("TURN_STEP_LIMIT");
      expect(modelCalls).toBe(3);
    } finally {
      await session.close();
    }
  });
});
