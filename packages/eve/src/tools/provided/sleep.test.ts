import { describe, expect, it } from "vitest";

import { createCoreSession, memory } from "#embed/core-session.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { sleep } from "#tools/provided/sleep.js";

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
});
