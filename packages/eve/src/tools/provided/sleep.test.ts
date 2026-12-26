import { describe, expect, it } from "vitest";

import { createCoreSession, memory } from "#embed/core-session.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { createSleep, sleep } from "#tools/provided/sleep.js";
import { MAX_SLEEP_SECONDS } from "#tools/schema.js";

describe("sleep", () => {
  it("defines a model-facing resumable tool", () => {
    const definition = sleep;

    expect(definition.description).toContain("before continuing");
    expect(definition.execute).toBeTypeOf("function");
  });

  it("waits durably for the requested number of seconds and resumes on wake", async () => {
    let clock = 10_000;
    const session = createCoreSession({
      agent: {
        defaultTools: false,
        model: createScriptedModel([
          { toolCall: { id: "sleep-1", input: { seconds: 2.5001 }, name: "sleep" } },
          ({ prompt }) => `Done:${JSON.stringify(prompt.at(-1))}`,
        ]).model,
        name: "sleep-test",
        tools: { sleep },
      },
      now: () => clock,
      storage: memory(),
    });

    const parked = await session.send("Nap.");
    expect(parked.status).toBe("parked");
    expect(parked.wakeAt).toBe(12_501);

    clock = 12_501;
    const settled = await session.wake();
    expect(settled?.status).toBe("idle");
    expect(settled?.settledTurn?.output).toContain("2.5001");
  });

  it("stops when steering arrives during the wait", async () => {
    let clock = 10_000;
    const session = createCoreSession({
      agent: {
        defaultTools: false,
        model: createScriptedModel([
          { toolCall: { id: "sleep-2", input: { seconds: 600 }, name: "sleep" } },
          ({ prompt }) => `Interrupted:${JSON.stringify(prompt)}`,
        ]).model,
        name: "sleep-steer-test",
        tools: { sleep },
      },
      now: () => clock,
      storage: memory(),
    });

    const parked = await session.send("Sleep a long time.");
    expect(parked.status).toBe("parked");
    expect(parked.wakeAt).toBe(610_000);

    const steered = await session.send("Wake up now.", { turnPolicy: "steer" });
    expect(steered.status).toBe("idle");
    expect(String(steered.settledTurn?.output).toLowerCase()).toContain("interrupted");
  });

  it("supports createSleep({ maxSeconds }) with bounded schema, description, and core validation", async () => {
    expect(createSleep()).toBe(sleep);

    const capped = createSleep({ maxSeconds: 15 * 60 });
    expect(capped.description).toContain("15 minutes");
    expect(createSleep({ maxSeconds: 30 }).description).toContain("30 seconds");

    expect(() => createSleep({ maxSeconds: 0 })).toThrow(RangeError);
    expect(() => createSleep({ maxSeconds: -5 })).toThrow(RangeError);
    expect(() => createSleep({ maxSeconds: Number.NaN })).toThrow(RangeError);
    expect(() => createSleep({ maxSeconds: MAX_SLEEP_SECONDS + 1 })).toThrow(RangeError);

    let clock = 10_000;
    const session = createCoreSession({
      agent: {
        defaultTools: false,
        model: createScriptedModel([
          { toolCall: { id: "sleep-over", input: { seconds: 901 }, name: "sleep" } },
          ({ prompt }) => `Rejected:${JSON.stringify(prompt.at(-1))}`,
        ]).model,
        name: "sleep-cap-test",
        tools: { sleep: capped },
      },
      now: () => clock,
      storage: memory(),
    });

    const settled = await session.send("Sleep too long.");
    expect(settled.status).toBe("idle");
    expect(settled.settledTurn?.output).toContain("900");
  });
});
