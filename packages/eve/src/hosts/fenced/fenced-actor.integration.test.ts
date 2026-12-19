import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "#compiled/zod/index.js";

import { createCoreAgent } from "#embed/core-agent.js";
import { createCoreSession } from "#embed/core-session.js";
import { sqlite } from "#embed/core-sqlite.js";
import { defineResumableTool } from "#hosts/fenced/durable-tools.js";
import { createFencedActorRuntime } from "#hosts/fenced/fenced-actor.js";
import { parseSessionRecord, sessionStorageKey } from "#hosts/fenced/session-record.js";
import { createSqliteStorage } from "#hosts/fenced/sqlite-storage.js";
import { storedProjection } from "#harness/session-machine/view.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { defineState } from "#definitions/authoring/state.js";
import { defineTool } from "#tools/definition.js";

describe("FencedActor with node:sqlite persistence", () => {
  it("survives closing and reopening the SQLite database mid-turn with approval and defineState intact", async () => {
    const dir = mkdtempSync(join(tmpdir(), "eve-fenced-actor-"));
    const dbPath = join(dir, "sessions.sqlite");
    const visits = defineState<number>("actor-visits-sqlite", () => 0);

    try {
      let call = 0;
      const makeModel = () =>
        createScriptedModel(
          () => {
            call += 1;
            return call === 1
              ? { toolCall: { id: "tc-disk-1", input: { note: "disk" }, name: "record_visit" } }
              : `SQLite visits=${visits.get()}`;
          },
          { chunkDelayInMs: null },
        ).model;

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
        ...core1,
        capabilities: { requestInput: true },
        storage: storage1,
      });

      const first = await actor1.deliver("sess-sqlite-1", { message: "Record visit" });
      expect(first.status).toBe("parked");
      const interactionId = first.openInteractionIds[0]!;
      storage1.close?.();

      const storage2 = createSqliteStorage(dbPath);
      const core2 = makeAgent();
      const actor2 = createFencedActorRuntime({
        ...core2,
        capabilities: { requestInput: true },
        storage: storage2,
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
  }, 90_000);

  it("resumes a sleeping durable subagent across closing and reopening SQLite without replaying ctx.step", async () => {
    const dir = mkdtempSync(join(tmpdir(), "eve-fenced-subagent-"));
    const dbPath = join(dir, "subagents.sqlite");
    let clock = 5_000;
    let fetchRuns = 0;

    const makeAgent = () => ({
      instructions: "Coordinator.",
      model: createScriptedModel(
        (opts) =>
          JSON.stringify(opts.prompt).includes("Order 99 fetched after sleep.")
            ? "Disk subagent finished order 99."
            : {
                toolCall: {
                  id: "disk-sub-1",
                  input: { prompt: "Fetch order 99" },
                  name: "worker",
                },
              },
        { chunkDelayInMs: null },
      ).model,
      modelContextWindowTokens: 128_000,
      name: "sqlite-parent",
      subagents: {
        worker: {
          description: "Durable SQLite worker.",
          model: createScriptedModel(
            (opts) =>
              JSON.stringify(opts.prompt).includes('"orderId":"99"') &&
              JSON.stringify(opts.prompt).includes('"run":1')
                ? "Order 99 fetched after sleep."
                : {
                    toolCall: { id: "disk-poll-1", input: { orderId: "99" }, name: "fetch_order" },
                  },
            { chunkDelayInMs: null },
          ).model,
          modelContextWindowTokens: 128_000,
          tools: {
            fetch_order: defineResumableTool<
              { readonly orderId: string },
              { readonly id: string; readonly run: number }
            >({
              description: "Fetch once then sleep.",
              inputSchema: z.object({ orderId: z.string() }),
              onSteer: "keep",
              resume: (record) => ({ done: record }),
              start: ({ orderId }, ctx) => {
                fetchRuns += 1;
                return {
                  state: { id: orderId, run: fetchRuns },
                  wait: { wakeAt: ctx.now() + 5_000 },
                };
              },
            }),
          },
        },
      },
    });

    const opened: ReturnType<typeof sqlite>[] = [];
    const openSqlite = () => {
      const store = sqlite(dbPath);
      opened.push(store);
      return store;
    };
    try {
      const session1 = createCoreSession({
        agent: makeAgent(),
        now: () => clock,
        sessionId: "sqlite-sub-parent",
        storage: openSqlite(),
      });
      const parked = await session1.send("Process order 99");
      expect(parked.status).toBe("parked");
      expect(parked.wakeAt).toBe(10_000);
      expect(fetchRuns).toBe(1);
      await session1.close();

      clock = 10_000;
      const session2 = createCoreSession({
        agent: makeAgent(),
        now: () => clock,
        sessionId: "sqlite-sub-parent",
        storage: openSqlite(),
      });
      expect(await session2.scanDueAlarms(10_000)).toContain("sqlite-sub-parent");
      const finished = await session2.wake();
      expect(finished?.status).toBe("idle");
      expect(finished?.settledTurn?.output).toBe("Disk subagent finished order 99.");
      expect(fetchRuns).toBe(1);
      expect(await session2.scanDueAlarms(10_000)).toEqual([]);
      await session2.close();
    } finally {
      for (const store of opened) await store.close?.();
      rmSync(dir, { force: true, recursive: true });
    }
  }, 90_000);

  it("relays a subagent approval and ctx.ask() question across closing and reopening SQLite", async () => {
    const dir = mkdtempSync(join(tmpdir(), "eve-fenced-relay-"));
    const dbPath = join(dir, "relay.sqlite");
    let ran = 0;
    let asked = 0;
    const said = (opts: { readonly prompt: unknown }, marker: string) =>
      JSON.stringify(opts.prompt).includes(marker);
    const opened: ReturnType<typeof sqlite>[] = [];
    const open = () => {
      const store = sqlite(dbPath);
      opened.push(store);
      return createCoreSession({
        agent: {
          model: createScriptedModel(
            (opts) =>
              said(opts, "Worker done")
                ? "Parent final: deployed to eu-west."
                : {
                    toolCall: {
                      id: "relay-sub-1",
                      input: { prompt: "Deploy safely" },
                      name: "worker",
                    },
                  },
            { chunkDelayInMs: null },
          ).model,
          modelContextWindowTokens: 128_000,
          subagents: {
            worker: {
              description: "Deploys after approval and a question.",
              model: createScriptedModel(
                (opts) =>
                  said(opts, "eu-west")
                    ? "Worker done: eu-west."
                    : said(opts, "DANGER-RAN")
                      ? { toolCall: { id: "pick-1", input: {}, name: "pick_region" } }
                      : { toolCall: { id: "danger-1", input: {}, name: "danger" } },
                { chunkDelayInMs: null },
              ).model,
              modelContextWindowTokens: 128_000,
              tools: {
                danger: defineTool({
                  approval: () => "user-approval",
                  description: "Dangerous.",
                  execute: async () => {
                    ran += 1;
                    return "DANGER-RAN";
                  },
                  inputSchema: z.object({}),
                }),
                pick_region: defineResumableTool({
                  description: "Ask for a region.",
                  inputSchema: z.object({}),
                  onSteer: "keep",
                  resume: (_state, event) => ({
                    done: { region: event.kind === "answer" ? (event.answer.text ?? "") : "" },
                  }),
                  start: () => {
                    asked += 1;
                    return { state: null, wait: { ask: { prompt: "Which region?" } } };
                  },
                }),
              },
            },
          },
        },
        sessionId: "sqlite-relay-parent",
        storage: store,
      });
    };

    try {
      const first = open();
      expect((await first.send("Deploy")).status).toBe("parked");
      const [approval] = await first.pending();
      expect(approval?.request.kind).toBe("approval");
      await first.close();

      const second = open();
      expect(await second.pending()).toEqual([approval]);
      const asking = await second.answer(approval!.interactionId, { optionId: "approve" });
      expect(asking.status).toBe("parked");
      expect(ran).toBe(1);
      const [question] = await second.pending();
      expect(question).toMatchObject({
        interactionId: "relay-sub-1~turn_0:pick-1:ask:0",
        request: { kind: "question", prompt: "Which region?" },
      });
      await second.close();

      const third = open();
      expect(await third.pending()).toEqual([question]);
      const finished = await third.answer(question!.interactionId, { text: "eu-west" });
      expect(finished.status).toBe("idle");
      expect(finished.settledTurn?.output).toBe("Parent final: deployed to eu-west.");
      expect(ran).toBe(1);
      expect(asked).toBe(1);
      expect(await third.pending()).toEqual([]);
      await third.close();
    } finally {
      for (const store of opened) await store.close?.();
      rmSync(dir, { force: true, recursive: true });
    }
  }, 90_000);

  it("replays parent and subagent streams, including a terminal commit interrupted before draining", async () => {
    const dir = mkdtempSync(join(tmpdir(), "eve-fenced-stream-"));
    const dbPath = join(dir, "streams.sqlite");
    const sessionId = "sqlite-stream-1";

    const makeAgent = () => ({
      instructions: "Coordinator.",
      model: createScriptedModel(
        (opts) => {
          const prompt = JSON.stringify(opts.prompt);
          if (prompt.includes("Second turn")) return "Second reply.";
          if (prompt.includes("Subagent note.")) return "First reply with subagent note.";
          return {
            toolCall: {
              id: "disk-stream-sub-1",
              input: { prompt: "Write a note" },
              name: "helper",
            },
          };
        },
        { chunkDelayInMs: null },
      ).model,
      modelContextWindowTokens: 128_000,
      name: "sqlite-stream-parent",
      subagents: {
        helper: {
          description: "Writes a short note.",
          model: createScriptedModel(["Subagent note."], { chunkDelayInMs: null }).model,
          modelContextWindowTokens: 128_000,
        },
      },
    });

    const opened: ReturnType<typeof sqlite>[] = [];
    const openSqlite = () => {
      const store = sqlite(dbPath);
      opened.push(store);
      return store;
    };
    try {
      const session1 = createCoreSession({
        agent: makeAgent(),
        sessionId,
        storage: openSqlite(),
      });
      const first = await session1.send("First turn");
      expect(first.settledTurn?.output).toBe("First reply with subagent note.");
      await session1.close();

      const disk = openSqlite();
      const cut = new Error("Worker stopped after committing the terminal record");
      let crashed = false;
      const session2 = createCoreSession({
        agent: makeAgent(),
        sessionId,
        storage: {
          ...disk,
          async cas(key, version, value) {
            if (crashed) throw cut;
            const result = await disk.cas(key, version, value);
            if (
              result.ok &&
              key === sessionStorageKey(sessionId) &&
              storedProjection(parseSessionRecord(value).state).view.session.status === "ended"
            ) {
              crashed = true;
              throw cut;
            }
            return result;
          },
        },
      });
      const parentBeforeSecond: string[] = [];
      for await (const event of session2.stream({ follow: false })) {
        parentBeforeSecond.push(event.type);
      }
      expect(parentBeforeSecond).toContain("session.started");
      expect(parentBeforeSecond).toContain("turn.settled");

      const childTypes: string[] = [];
      for await (const event of session2
        .agent("sqlite-stream-1::sub::disk-stream-sub-1")
        .stream({ follow: false })) {
        childTypes.push(event.type);
      }
      expect(childTypes).toContain("session.started");
      expect(childTypes).toContain("turn.settled");

      const second = await session2.send("Second turn");
      expect(second.settledTurn?.output).toBe("Second reply.");
      try {
        await expect(session2.end("finished")).rejects.toThrow(cut);
      } finally {
        session2.close();
      }

      const session3 = createCoreSession({
        agent: makeAgent(),
        sessionId,
        storage: openSqlite(),
      });
      try {
        const allTypes: string[] = [];
        for await (const event of session3.stream({ follow: false })) allTypes.push(event.type);
        expect(allTypes.filter((type) => type === "turn.settled")).toHaveLength(2);
        expect(allTypes.at(-1)).toBe("session.ended");
        expect(await session3.storage.get(`lines:${sessionId}/closed`)).toMatchObject({
          value: "closed",
        });
      } finally {
        await session3.close();
      }
    } finally {
      for (const store of opened) await store.close?.();
      rmSync(dir, { force: true, recursive: true });
    }
  }, 90_000);
});
