import { describe, expect, it } from "vitest";
import { z } from "zod";

import type { WorldPort } from "#hosts/world/world-port.js";
import { createWorldAgentRuntime, type WorldAgentRuntime } from "#hosts/world/world-subagents.js";
import { createSimulatedWorld } from "#testing/simulated-world.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { defineTool } from "#tools/definition.js";

describe("WorldActor platform runtime deadline", () => {
  const setup = () => {
    const { world: base } = createSimulatedWorld({ now: () => Date.now() });
    const deadline = new Date(Date.now() + 60_000);
    const world: WorldPort = { ...base, getRuntimeDeadline: async () => deadline };
    const seen: Array<number | undefined> = [];
    const shutdown = new AbortController();
    let calls = 0;
    const makeRuntime = (options: { readonly shutdownSignal?: AbortSignal } = {}) => {
      const runtime: WorldAgentRuntime = createWorldAgentRuntime(
        {
          instructions: "Call probe, then answer.",
          model: createScriptedModel(() => {
            calls += 1;
            return calls <= 2
              ? { toolCall: { id: `probe-${calls}`, input: {}, name: "probe" } }
              : "done";
          }).model,
          modelContextWindowTokens: 128_000,
          name: "deadline-agent",
          tools: {
            probe: defineTool({
              description: "Record drive limits.",
              execute: async () => {
                seen.push(runtime.driveLimits("s-deadline")?.deadlineAt);
                if (options.shutdownSignal !== undefined) shutdown.abort();
                return { ok: true };
              },
              inputSchema: z.object({}),
            }),
          },
        },
        { maxStepsPerSlice: 1, world, ...options },
      );
      return runtime;
    };
    return { deadline, makeRuntime, seen, shutdown };
  };

  it("bounds an in-request deliver by world.getRuntimeDeadline()", async () => {
    const { deadline, makeRuntime, seen } = setup();
    const result = await makeRuntime().deliver("s-deadline", { message: "Go" });
    expect(result.settledTurn?.output).toBe("done");
    expect(seen).toHaveLength(2);
    expect(seen.every((at) => at !== undefined && at < deadline.getTime())).toBe(true);
  });

  it("bounds a detached in-request deliver by world.getRuntimeDeadline()", async () => {
    const { deadline, makeRuntime, seen } = setup();
    await makeRuntime().deliver("s-deadline", { message: "Go" }, { detached: true });
    await expect.poll(() => seen.length).toBe(2);
    expect(seen.every((at) => at !== undefined && at < deadline.getTime())).toBe(true);
  });

  it("bounds an in-request wake by world.getRuntimeDeadline()", async () => {
    const { deadline, makeRuntime, seen, shutdown } = setup();
    const first = await makeRuntime({ shutdownSignal: shutdown.signal }).deliver("s-deadline", {
      message: "Go",
    });
    expect(first.handover).toBe(true);
    expect(seen).toHaveLength(1);
    const resumed = await makeRuntime().wake("s-deadline");
    expect(resumed?.settledTurn?.output).toBe("done");
    expect(seen).toHaveLength(2);
    expect(seen[1]).toBeDefined();
    expect(seen[1]!).toBeLessThan(deadline.getTime());
  });
});
