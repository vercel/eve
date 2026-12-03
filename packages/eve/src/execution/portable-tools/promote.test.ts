import { describe, expect, it } from "vitest";

import { defineDurableTool } from "#execution/portable-tools/durable-tool.js";
import {
  runToolInlineOrPromote,
  UnsteppedSideEffectError,
} from "#execution/portable-tools/promote.js";

describe("promote-on-suspend & defineTool({ background })", () => {
  it("runs plain tools inline with zero promotion overhead", async () => {
    const result = await runToolInlineOrPromote({
      input: { x: 2 },
      execute: async (input) => input.x * 10,
    });
    expect(result).toEqual({ kind: "inline", output: 20 });
  });

  it("promotes when suspending after stepped side effects", async () => {
    const result = await runToolInlineOrPromote({
      input: { id: "1" },
      now: () => 500,
      execute: async (_input, ctx) => {
        await ctx.step("get-token", () => {
          ctx.trackSideEffect("getToken");
          return "tok";
        });
        await ctx.sleep(100);
        return "done";
      },
    });
    expect(result.kind).toBe("promoted");
    if (result.kind === "promoted") {
      expect(result.wait).toEqual({ kind: "sleep", key: "i0:sleep:100#1", wakeAt: 600 });
    }
  });

  it("throws UnsteppedSideEffectError if a side effect ran outside ctx.step before suspending", async () => {
    await expect(
      runToolInlineOrPromote({
        input: {},
        execute: async (_input, ctx) => {
          ctx.trackSideEffect("getToken");
          await ctx.sleep(100);
          return "never";
        },
      }),
    ).rejects.toBeInstanceOf(UnsteppedSideEffectError);
  });

  it("accepts background: true on defineDurableTool", () => {
    const tool = defineDurableTool({
      description: "Long-running portable task",
      background: true,
      inputSchema: { type: "object", properties: {} },
      async execute(_input, ctx) {
        await ctx.sleep(1_000);
        return { ok: true };
      },
    });
    expect(tool.background).toBe(true);
  });
});
