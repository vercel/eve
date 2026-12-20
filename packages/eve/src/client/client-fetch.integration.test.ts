import { afterEach, describe, expect, it, vi } from "vitest";

import { Client } from "#client/client.js";
import { memory } from "#hosts/runtime/fenced-strategy.js";
import { createFetchHandler } from "#hosts/runtime/fetch-handler.js";
import { createRuntime } from "#hosts/runtime/server-runtime.js";
import { createScriptedModel } from "#testing/scripted-model.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Client + createFetchHandler in-memory via custom fetch", () => {
  it("runs health, multi-turn send, snapshot, and end end-to-end without calling globalThis.fetch", async () => {
    const globalFetch = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("globalThis.fetch must not be called"));

    const agent = createRuntime({
      agent: {
        instructions: "Be concise.",
        model: createScriptedModel(["First reply.", "Second reply."]).model,
        modelContextWindowTokens: 128_000,
      },
      sessions: memory(),
    });

    const handler = createFetchHandler(agent, { public: true });
    const client = new Client({
      baseUrl: "https://eve.local",
      fetch: (input, init) => handler(input instanceof Request ? input : new Request(input, init)),
    });

    const health = await client.health();
    expect(health).toMatchObject({ ok: true, status: "ready" });

    const { delivery: firstDelivery, session } = await client.sessions.create({
      message: "Hello",
    });
    const firstResult = await firstDelivery.result();
    expect(firstResult).toMatchObject({ reply: "First reply.", status: "completed" });

    const secondDelivery = await session.send("Follow up");
    const secondResult = await secondDelivery.result();
    expect(secondResult).toMatchObject({ reply: "Second reply.", status: "completed" });

    const snapshot = await session.snapshot();
    expect(snapshot.session.sessionId).toBe(session.id);
    expect(snapshot.events.some((event) => event.type === "turn.settled")).toBe(true);

    const endDelivery = await session.end({ reason: "finished" });
    expect(endDelivery.sessionId).toBe(session.id);
    let sawEnded = false;
    for await (const event of session.stream()) {
      if (event.type === "session.ended") {
        sawEnded = true;
        break;
      }
    }
    expect(sawEnded).toBe(true);

    expect(globalFetch).not.toHaveBeenCalled();
  });
});
