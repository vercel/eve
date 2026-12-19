import { DEFAULT_SLEEP } from "#tools/core-default-tools.js";
import { sessionTables } from "#protocol/session-projection/session-view.js";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, describe, expect, it, vi } from "vitest";
import { z } from "#compiled/zod/index.js";

import type { RuntimeAgentDefinition } from "#hosts/runtime/blueprint.js";
import { postgres } from "#hosts/runtime/node-strategies.js";
import { createQueueHandler } from "#hosts/runtime/queue-handler.js";
import { createAgent } from "#hosts/runtime/server-runtime.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { defineTool } from "#tools/definition.js";

const pglite = await PGlite.create();

afterAll(async () => {
  await pglite.close();
});

describe("postgres() parity with world(): LISTEN/NOTIFY, wake webhooks, and >64KB blob spill", () => {
  it("wakes cross-replica live stream({ follow: true }) subscribers via Postgres LISTEN/NOTIFY", async () => {
    const table = "eve_pg_pubsub_live";
    const makeAgent = (reply: string) =>
      ({
        instructions: "Reply briefly.",
        model: createScriptedModel([reply]).model,
        modelContextWindowTokens: 128_000,
      }) satisfies RuntimeAgentDefinition;

    const replicaA = createAgent(makeAgent("unused"), {
      storage: postgres(pglite, { listen: { channel: "eve_test_live" }, table }),
    });
    const replicaB = createAgent(makeAgent("Hello from replica B!"), {
      storage: postgres(pglite, { listen: { channel: "eve_test_live" }, table }),
    });

    const controller = new AbortController();
    const seen: string[] = [];
    const streamIterator = replicaA
      .session("pg-live-1")
      .stream({ follow: true, signal: controller.signal })
      [Symbol.asyncIterator]();
    const firstEventPromise = streamIterator.next();
    const streaming = (async () => {
      let next = await firstEventPromise;
      while (!next.done) {
        const event = next.value;
        seen.push(event.type);
        if (event.type === "turn.settled") {
          controller.abort();
          break;
        }
        next = await streamIterator.next();
      }
    })();

    const res = await (await replicaB.session("pg-live-1").send("Ping replica B")).result();
    expect(res.reply).toBe("Hello from replica B!");

    await streaming;
    expect(seen).toContain("delivery.admitted");
    expect(seen).toContain("turn.settled");

    await replicaA.close();
    await replicaB.close();
  });

  it("wakes sleeping Postgres sessions via createQueueHandler() and enforces wakeSecret", async () => {
    let clock = 50_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => clock);
    const table = "eve_pg_wake_queue";
    const runtime = createAgent(
      {
        instructions: "Sleep then finish.",
        model: createScriptedModel([
          { toolCall: { id: "nap-pg", input: { seconds: 10 }, name: "sleep" } },
          "Woke from Postgres queue!",
        ]).model,
        modelContextWindowTokens: 128_000,
        tools: { sleep: DEFAULT_SLEEP },
      },
      { storage: postgres(pglite, { listen: false, table, wakeSecret: "top-secret-token" }) },
    );
    try {
      const delivery = await runtime.session("pg-sleep-1").send("Take a nap");
      const settledPromise = delivery.result();

      await vi.waitFor(
        async () => {
          const snap = await runtime.session("pg-sleep-1").snapshot();
          expect(
            Object.values(sessionTables(snap.view).calls).some(
              (c) => c.capability.name === "sleep",
            ),
          ).toBe(true);
        },
        { timeout: 10_000 },
      );

      const queue = createQueueHandler(runtime);
      const unauth = await queue(
        new Request("https://eve.local/api/wake", {
          body: JSON.stringify({ sweep: true }),
          headers: { "content-type": "application/json" },
          method: "POST",
        }),
      );
      expect(unauth.status).toBe(401);

      clock += 15_000;
      const ok = await queue(
        new Request("https://eve.local/api/wake", {
          body: JSON.stringify({ sweep: true }),
          headers: {
            authorization: "Bearer top-secret-token",
            "content-type": "application/json",
          },
          method: "POST",
        }),
      );
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({ ok: true, woken: ["pg-sleep-1"] });

      const settled = await settledPromise;
      expect(settled.reply).toBe("Woke from Postgres queue!");
    } finally {
      await runtime.close();
      nowSpy.mockRestore();
    }
  });

  it.each([
    { mode: "native", spillThresholdBytes: undefined },
    { mode: "chunked", spillThresholdBytes: 32 * 1024 },
  ])(
    "restores encrypted >64 KB tool outputs on another replica with $mode storage",
    async ({ mode, spillThresholdBytes }) => {
      const table = `eve_pg_blob_${mode}`;
      const key = new Uint8Array(32).fill(11);
      const bigPayload = `BIG-BLOB-MARKER-${"X".repeat(90_000)}`;
      let sawPayloadLength = 0;

      const makeAgent = () => {
        let step = 0;
        return {
          instructions: "Read large payload.",
          model: createScriptedModel((options) => {
            step += 1;
            if (step === 1) {
              return { toolCall: { id: "big-1", input: {}, name: "fetch_large" } };
            }
            const promptJson = JSON.stringify(options.prompt);
            if (promptJson.includes("BIG-BLOB-MARKER-")) sawPayloadLength = promptJson.length;
            return `Restored large payload (${bigPayload.length} chars).`;
          }).model,
          modelContextWindowTokens: 128_000,
          tools: {
            fetch_large: defineTool({
              description: "Returns a >64KB payload.",
              execute: async () => ({ body: bigPayload }),
              inputSchema: z.object({}),
            }),
          },
        } satisfies RuntimeAgentDefinition;
      };

      const rt1 = createAgent(makeAgent(), {
        storage: postgres(pglite, {
          encryption: { key },
          listen: false,
          spillThresholdBytes,
          table,
        }),
      });

      const res = await (await rt1.session("pg-blob-1").send("Fetch large")).result();
      expect(res.reply).toBe(`Restored large payload (${bigPayload.length} chars).`);
      expect(sawPayloadLength).toBeGreaterThan(90_000);

      const rows = await pglite.query<{ key: string; value: string }>(
        `SELECT key, value FROM "${table}"`,
      );
      const blobRows = rows.rows.filter((row) => row.key.startsWith("blob:"));
      if (mode === "native") expect(blobRows).toHaveLength(0);
      else expect(blobRows.length).toBeGreaterThan(1);
      for (const row of rows.rows) {
        expect(row.value).not.toContain("BIG-BLOB-MARKER-");
        expect(row.value.startsWith("enc1:")).toBe(true);
      }

      const restored = createScriptedModel(["Still here."]);
      const rt2 = createAgent(
        { model: restored.model, modelContextWindowTokens: 128_000 },
        {
          storage: postgres(pglite, {
            encryption: { key },
            listen: false,
            spillThresholdBytes,
            table,
          }),
        },
      );
      const followUp = await rt2.session("pg-blob-1").send("What did the tool return?");
      expect((await followUp.result()).reply).toBe("Still here.");
      expect(JSON.stringify(restored.calls[0]?.prompt)).toContain(bigPayload);

      await rt1.close();
      await rt2.close();
    },
  );
});
