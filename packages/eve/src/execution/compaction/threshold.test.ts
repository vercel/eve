import "#runtime/register-eve-host.js";

import { describe, expect, it } from "vitest";

import { createCoreSession, memory } from "#embed/core-session.js";
import { defineHarness } from "#shared/harness-definition.js";
import { createScriptedModel } from "#testing/scripted-model.js";

const NOTES = "Alice's notes on the quarterly release. ".repeat(14_000);

async function compactions(input: { readonly dynamic: boolean; readonly window: number }) {
  const scripted = createScriptedModel(() => "Noted.", {
    modelId: "threshold-scripted",
    provider: "eve-test",
  });
  const session = createCoreSession({
    agent: input.dynamic
      ? {
          harness: defineHarness({
            model: () => ({ model: scripted.model, modelContextWindowTokens: input.window }),
          }),
          model: scripted.model,
        }
      : {
          model: scripted.model,
          modelContextWindowTokens: input.window,
        },
    storage: memory(),
  });
  try {
    await session.send(NOTES);
    await session.send("And the second part?");
    let started = 0;
    for await (const event of session.stream({ follow: false })) {
      if (event.type === "context.started") started += 1;
    }
    return started;
  } finally {
    session.close();
  }
}

describe("the compaction threshold", () => {
  it("is a share of a dynamic model's context window", async () => {
    expect(await compactions({ dynamic: true, window: 1_000_000 })).toBe(0);
    expect(await compactions({ dynamic: true, window: 150_000 })).toBeGreaterThan(0);
  });

  it("is a share of agent.ts's model's context window", async () => {
    expect(await compactions({ dynamic: false, window: 1_000_000 })).toBe(0);
    expect(await compactions({ dynamic: false, window: 150_000 })).toBeGreaterThan(0);
  });
});
