import { describe, expect, it } from "vitest";

import { createMemoryStorage } from "#hosts/fenced/storage.js";
import { createAgent } from "#hosts/runtime/create-runtime.js";
import { storage as storageStrategy } from "#hosts/runtime/fenced-strategy.js";
import { getRuntimeBackend } from "#hosts/runtime/internal.js";
import { createScriptedModel } from "#testing/scripted-model.js";

describe("delivery seek with caller-supplied deliveryId", () => {
  it("replays from zero when history seeding leaves the acceptance offset unset", async () => {
    const sessionId = "sess-seeded-delivery";
    const inner = createMemoryStorage();
    const sendReturned = Promise.withResolvers<void>();
    const driveFinished = Promise.withResolvers<void>();
    let firstChunkListing = true;
    const storage = {
      ...inner,
      async list(prefix: string) {
        if (prefix === `lines:${sessionId}/c/` && firstChunkListing) {
          firstChunkListing = false;
          await Promise.race([sendReturned.promise, driveFinished.promise]);
        }
        return inner.list(prefix);
      },
    };
    const { model } = createScriptedModel(["new reply"]);
    const agent = createAgent(
      { model: "test/m" },
      { resolveModel: () => model, storage: storageStrategy(storage) },
    );
    try {
      const backend = getRuntimeBackend(agent);
      expect(
        await backend.seedHistory(sessionId, [
          { role: "user", text: "earlier turn" },
          { role: "assistant", text: "earlier reply" },
        ]),
      ).toBe(true);
      const seeded = await backend.readRecord(sessionId);
      expect(seeded).toMatchObject({ sessionId });
      expect(seeded?.nextLineSeq).toBeUndefined();

      const markDriveFinished = () => driveFinished.resolve();
      const delivery = await agent.session(sessionId).send("new turn", {
        deliveryId: "new-delivery",
        waitUntil: (drive) => void drive.then(markDriveFinished, markDriveFinished),
      });
      sendReturned.resolve();
      await driveFinished.promise;
      await expect(delivery.result({ signal: AbortSignal.timeout(1000) })).resolves.toMatchObject({
        reply: "new reply",
        status: "completed",
      });
    } finally {
      sendReturned.resolve();
      await agent.close();
    }
  });

  it("starts newly admitted caller deliveries at acceptedNextLineSeq and falls back to 0 on duplicates", async () => {
    const inner = createMemoryStorage();
    let lineGets = 0;
    const storage = {
      ...inner,
      get: async (key: string) => {
        if (key.startsWith("lines:")) lineGets += 1;
        return inner.get(key);
      },
    };
    const { model } = createScriptedModel(["reply-1", "reply-2", "reply-3"]);
    const agent1 = createAgent(
      { model: "test/m" },
      {
        resolveModel: () => model,
        storage: storageStrategy(storage),
      },
    );
    try {
      const session = agent1.session("sess-delivery-seek");
      const r1 = await (await session.send("turn 1", { deliveryId: "del-1" })).result();
      expect(r1).toMatchObject({ reply: "reply-1", status: "completed" });

      lineGets = 0;
      const r2 = await (await session.send("turn 2", { deliveryId: "del-2" })).result();
      expect(r2).toMatchObject({ reply: "reply-2", status: "completed" });
      expect(lineGets).toBe(0);
    } finally {
      await agent1.close();
    }

    const agent2 = createAgent(
      { model: "test/m" },
      {
        resolveModel: () => model,
        storage: storageStrategy(storage),
      },
    );
    try {
      const session = agent2.session("sess-delivery-seek");
      lineGets = 0;
      const r3 = await (await session.send("turn 3", { deliveryId: "del-3" })).result();
      expect(r3).toMatchObject({ reply: "reply-3", status: "completed" });
      expect(lineGets).toBe(0);

      const dup = await (await session.send("turn 1", { deliveryId: "del-1" })).result();
      expect(dup).toMatchObject({ reply: "reply-1", status: "completed" });
      expect(lineGets).toBeGreaterThan(0);
    } finally {
      await agent2.close();
    }
  });
});
