import { describe, expect, it } from "vitest";
import { z } from "zod";

import { createCoreSession, memory } from "#embed/core-session.js";
import { createMaxStepsHarness } from "#execution/core/max-steps-harness.js";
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
});
