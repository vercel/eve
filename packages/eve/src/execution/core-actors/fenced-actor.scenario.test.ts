import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "#compiled/zod/index.js";

import { createCoreAgent } from "#embed/core-agent.js";
import { createCoreSession, sqlite } from "#embed/core-session.js";
import { defineBuiltinDurableTool } from "#execution/core-actors/durable-tools.js";
import { createFencedActorRuntime } from "#execution/core-actors/fenced-actor.js";
import { createSqliteStorage } from "#execution/core-actors/storage.js";
import { createScriptedModel } from "#internal/testing/scripted-model.js";
import { defineState } from "#public/definitions/state.js";
import { defineTool } from "#tools/definition.js";

describe("FencedActor with node:sqlite persistence", () => {
  it("survives closing and reopening the SQLite database mid-turn with approval and defineState intact", async () => {
    const dir = mkdtempSync(join(tmpdir(), "eve-fenced-actor-"));
    const dbPath = join(dir, "sessions.sqlite");
    const visits = defineState<number>("actor-visits-sqlite", () => 0);

    try {
      let call = 0;
      const makeModel = () =>
        createScriptedModel(() => {
          call += 1;
          return call === 1
            ? { toolCall: { id: "tc-disk-1", input: { note: "disk" }, name: "record_visit" } }
            : `SQLite visits=${visits.get()}`;
        }).model;

      const makeAgent = () =>
        createCoreAgent({
          instructions: "SQLite assistant.",
          model: makeModel(),
          modelContextWindowTokens: 128_000,
          name: "sqlite-actor-agent",
          tools: {
            record_visit: defineTool({
              approval: () => "user-approval",
              description: "Record a visit.",
              execute: async ({ note }) => {
                visits.update((n) => n + 1);
                return { note, visits: visits.get() };
              },
              inputSchema: z.object({ note: z.string() }),
            }),
          },
        });

      const storage1 = createSqliteStorage(dbPath);
      const core1 = makeAgent();
      const actor1 = createFencedActorRuntime({
        agent: core1.agent,
        capabilities: { requestInput: true },
        resolveModel: core1.resolveModel,
        storage: storage1,
        tools: core1.tools,
      });

      const first = await actor1.deliver("sess-sqlite-1", { message: "Record visit" });
      expect(first.status).toBe("parked");
      const interactionId = first.openInteractionIds[0]!;
      storage1.close?.();

      const storage2 = createSqliteStorage(dbPath);
      const core2 = makeAgent();
      const actor2 = createFencedActorRuntime({
        agent: core2.agent,
        capabilities: { requestInput: true },
        resolveModel: core2.resolveModel,
        storage: storage2,
        tools: core2.tools,
      });

      const second = await actor2.deliver("sess-sqlite-1", {
        answers: [
          {
            deliveryId: "d-sqlite-1",
            interactionId,
            optionId: "approve",
            responseId: "r-sqlite-1",
          },
        ],
        deliveries: [{ deliveryId: "d-sqlite-1", parts: [] }],
      });
      expect(second.status).toBe("idle");
      expect(second.fence).toBe(2);
      expect(second.settledTurn?.output).toBe("SQLite visits=1");
      storage2.close?.();
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  });

  it("resumes a sleeping durable subagent across closing and reopening SQLite without replaying ctx.step", async () => {
    const dir = mkdtempSync(join(tmpdir(), "eve-fenced-subagent-"));
    const dbPath = join(dir, "subagents.sqlite");
    let clock = 5_000;
    let fetchRuns = 0;

    const makeAgent = () => ({
      instructions: "Coordinator.",
      model: createScriptedModel((opts) =>
        JSON.stringify(opts.prompt).includes("Order 99 fetched after sleep.")
          ? "Disk subagent finished order 99."
          : {
              toolCall: {
                id: "disk-sub-1",
                input: { prompt: "Fetch order 99", target: "worker" },
                name: "agent",
              },
            },
      ).model,
      modelContextWindowTokens: 128_000,
      name: "sqlite-parent",
      subagents: {
        worker: {
          description: "Durable SQLite worker.",
          model: createScriptedModel((opts) =>
            JSON.stringify(opts.prompt).includes('"orderId":"99"') &&
            JSON.stringify(opts.prompt).includes('"run":1')
              ? "Order 99 fetched after sleep."
              : { toolCall: { id: "disk-poll-1", input: { orderId: "99" }, name: "fetch_order" } },
          ).model,
          modelContextWindowTokens: 128_000,
          tools: {
            fetch_order: defineBuiltinDurableTool({
              description: "Fetch once then sleep.",
              inputSchema: z.object({ orderId: z.string() }),
              run: async ({ orderId }: { readonly orderId: string }, ctx) => {
                const record = await ctx.step("fetch", () => {
                  fetchRuns += 1;
                  return { id: orderId, run: fetchRuns };
                });
                await ctx.sleep(5_000);
                return record;
              },
            }),
          },
        },
      },
    });

    try {
      const session1 = createCoreSession({
        agent: makeAgent(),
        now: () => clock,
        sessionId: "sqlite-sub-parent",
        storage: sqlite(dbPath),
      });
      const parked = await session1.send("Process order 99");
      expect(parked.status).toBe("parked");
      expect(parked.wakeAt).toBe(10_000);
      expect(fetchRuns).toBe(1);
      session1.close();

      clock = 10_000;
      const session2 = createCoreSession({
        agent: makeAgent(),
        now: () => clock,
        sessionId: "sqlite-sub-parent",
        storage: sqlite(dbPath),
      });
      expect(await session2.scanDueAlarms(10_000)).toContain("sqlite-sub-parent");
      const finished = await session2.wake();
      expect(finished?.status).toBe("idle");
      expect(finished?.settledTurn?.output).toBe("Disk subagent finished order 99.");
      expect(fetchRuns).toBe(1);
      expect(await session2.scanDueAlarms(10_000)).toEqual([]);
      session2.close();
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  });
});
