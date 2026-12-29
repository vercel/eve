import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { World } from "@workflow/world";
import { z } from "zod";
import { defineState } from "#definitions/authoring/state.js";
import { mockModel } from "#evals/mock-model.js";
import { defineResumableTool } from "#hosts/fenced/durable-tools.js";
import type { WorldActorRuntime } from "#hosts/world/world-actor.js";
import { mintWorldRunId } from "#hosts/world/world-actor-io.js";
import { createWorldAgentRuntime } from "#hosts/world/world-subagents.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import {
  checkedReplay,
  createTestKeyResolver,
  openLocalWorldBackend,
  openPostgresWorldBackend,
  sid,
  until,
  type TestWorldBackend,
} from "#testing/world-test-backends.js";
import { defineTool } from "#tools/definition.js";

const keyFor = createTestKeyResolver(7);

function leakForms(secret: string): string[] {
  const forms = [secret];
  for (let pad = 0; pad < 3; pad += 1) {
    const encoded = Buffer.concat([Buffer.alloc(pad), Buffer.from(secret)]).toString("base64");
    forms.push(encoded.slice(Math.ceil((pad * 8) / 6), -4));
  }
  return forms;
}

const leaked = (bytes: Buffer, secret: string) =>
  leakForms(secret).some((form) => bytes.includes(Buffer.from(form, "latin1")));

const untilDrained = (runtime: WorldActorRuntime, sessionId: string) =>
  until(async () => {
    const record = await runtime.getRecord(sessionId);
    return record?.ownerId === undefined && record?.pendingInputs.length === 0 ? record : undefined;
  }, `session "${sessionId}" to drain its mailbox`);

async function stepNames(world: World, runId: string) {
  const names: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await world.events.list({
      pagination: { cursor, limit: 1000 },
      resolveData: "all",
      runId,
    });
    for (const event of page.data) {
      if (event.eventType === "step_started") names.push(String(event.eventData?.stepName));
    }
    cursor = page.hasMore && page.cursor !== null ? page.cursor : undefined;
  } while (cursor !== undefined);
  return names;
}

function backendSuite(name: string, open: () => Promise<TestWorldBackend>) {
  describe(`WorldActor on ${name}`, () => {
    let backend: TestWorldBackend;
    beforeAll(async () => {
      backend = await open();
    }, 60_000);
    afterAll(async () => {
      await backend?.close();
    });

    it("runs multi-turn chat with inline tools and defineState across runtime instances, and stores a v27-valid stream", async () => {
      const visits = defineState<number>(`world-visits-${name}`, () => 0);
      let calls = 0;
      const agent = () => ({
        instructions: "Count visits.",
        model: createScriptedModel(() => {
          calls += 1;
          if (calls <= 2) return { toolCall: { id: `v-${calls}`, input: {}, name: "visit" } };
          return `Reply ${calls} (visits=${visits.get()})`;
        }).model,
        modelContextWindowTokens: 128_000,
        name: "world-chat",
        tools: {
          visit: defineTool({
            description: "Record a visit.",
            execute: async () => {
              visits.update((n) => n + 1);
              return { visits: visits.get() };
            },
            inputSchema: z.object({}),
          }),
        },
      });
      const sessionId = sid("chat");
      const first = createWorldAgentRuntime(agent(), { world: backend.world });
      const turn1 = await first.deliver(sessionId, { message: "Visit twice" });
      expect(turn1.status).toBe("idle");
      expect(turn1.settledTurn?.output).toBe("Reply 3 (visits=2)");

      const second = createWorldAgentRuntime(agent(), { world: backend.world });
      const live = new AbortController();
      const tailed: string[] = [];
      const following = (async () => {
        for await (const event of first.stream(sessionId, { signal: live.signal })) {
          tailed.push(event.type);
          if (tailed.filter((type) => type === "turn.settled").length === 2) live.abort();
        }
      })();
      const turn2 = await second.deliver(sessionId, { message: "And now?" });
      await following;
      expect(tailed.filter((type) => type === "turn.started")).toHaveLength(2);
      expect(turn2.settledTurn?.output).toBe("Reply 4 (visits=2)");
      expect(turn2.fence).toBe(turn1.fence + 1);
      const record = await second.getRecord(sessionId);
      expect(record?.userState?.[`world-visits-${name}`]).toBe(2);
      expect(record?.ownerId).toBeUndefined();

      const replay = await checkedReplay(
        createWorldAgentRuntime(agent(), { world: backend.world }),
        sessionId,
      );
      expect(replay.lines.map(({ seq }) => seq)).toEqual(replay.lines.map((_, index) => index));
      expect(replay.lines.length).toBe(record?.nextLineSeq);
      expect(replay.violations).toEqual([]);
      const events = [];
      for await (const event of second.stream(sessionId, { follow: false })) {
        events.push(event.type);
      }
      expect(events.filter((type) => type === "turn.settled")).toHaveLength(2);
    });

    it("commits a simple turn as a lease delta plus a settle delta and rebuilds it cold", async () => {
      const agent = () => ({
        instructions: "Echo.",
        model: mockModel(({ lastUserMessage }) => `echo:${lastUserMessage}`),
        modelContextWindowTokens: 128_000,
        name: "world-lean",
      });
      const sessionId = sid("lean");
      const warm = createWorldAgentRuntime(agent(), { world: backend.world });
      for (let turn = 1; turn <= 20; turn += 1) {
        await warm.deliver(sessionId, { message: `turn ${turn}` });
      }
      const names = await stepNames(backend.world, (await warm.runIdOf(sessionId))!);
      const count = (stepName: string) => names.filter((step) => step === stepName).length;
      expect(count("eve.checkpoint") + count("eve.delta")).toBe(40);
      expect(count("eve.checkpoint")).toBeLessThanOrEqual(3);
      expect(count("eve.chunk")).toBe(0);

      const cold = createWorldAgentRuntime(agent(), { world: backend.world });
      const record = await cold.getRecord(sessionId);
      expect(record?.deliveredIds).toHaveLength(20);
      expect(record?.historyChunkIds).toHaveLength(2);
      expect(record?.ownerId).toBeUndefined();
      expect(record?.historyTail).toHaveLength(8);
      const history = await cold.history(sessionId);
      expect(history).toHaveLength(40);
      expect(JSON.stringify(history.at(-1))).toContain("echo:turn 20");
      const next = await cold.deliver(sessionId, { message: "turn 21" });
      expect(next.settledTurn?.output).toBe("echo:turn 21");
    });

    it("pauses on approval, survives a cold reopen, and settles after approve", async () => {
      let calls = 0;
      const executed: string[] = [];
      const agent = () => ({
        instructions: "Ask before deleting.",
        model: createScriptedModel(() => {
          calls += 1;
          return calls === 1
            ? { toolCall: { id: "del-1", input: { path: "/tmp/x" }, name: "remove" } }
            : "Removed.";
        }).model,
        modelContextWindowTokens: 128_000,
        name: "world-approval",
        tools: {
          remove: defineTool({
            approval: () => "user-approval",
            description: "Remove a file.",
            execute: async ({ path }) => {
              executed.push(path);
              return { removed: path };
            },
            inputSchema: z.object({ path: z.string() }),
          }),
        },
      });
      const sessionId = sid("approval");
      const parked = await createWorldAgentRuntime(agent(), {
        capabilities: { requestInput: true },
        world: backend.world,
      }).deliver(sessionId, { message: "Remove /tmp/x" });
      expect(parked.status).toBe("parked");
      expect(parked.openInteractionIds).toHaveLength(1);
      expect(executed).toEqual([]);

      const reopened = createWorldAgentRuntime(agent(), {
        capabilities: { requestInput: true },
        world: backend.world,
      });
      const settled = await reopened.deliver(sessionId, {
        answers: [
          {
            deliveryId: "d-approve",
            interactionId: parked.openInteractionIds[0]!,
            optionId: "approve",
            responseId: "r-approve",
          },
        ],
        deliveries: [{ deliveryId: "d-approve", parts: [] }],
      });
      expect(settled.status).toBe("idle");
      expect(settled.settledTurn?.output).toBe("Removed.");
      expect(executed).toEqual(["/tmp/x"]);
    });

    it("parks a durable ctx.step + ctx.sleep tool, reports the alarm, and settles on wake", async () => {
      let clock = Date.now();
      const stepRuns: string[] = [];
      const runtime = createWorldAgentRuntime(
        {
          instructions: "Fetch then wait.",
          model: createScriptedModel([
            { toolCall: { id: "job-1", input: { ms: 5_000 }, name: "job" } },
            "Job done.",
          ]).model,
          modelContextWindowTokens: 128_000,
          name: "world-durable",
          tools: {
            job: defineResumableTool<
              { readonly ms: number },
              { readonly fetched: { readonly ok: true } }
            >({
              description: "Fetch, then sleep.",
              inputSchema: z.object({ ms: z.number() }),
              onSteer: "keep",
              resume: ({ fetched }) => ({ done: { fetched } }),
              start: ({ ms }, ctx) => {
                stepRuns.push("fetch");
                return { state: { fetched: { ok: true } }, wait: { wakeAt: ctx.now() + ms } };
              },
            }),
          },
        },
        { now: () => clock, world: backend.world },
      );
      const sessionId = sid("durable");
      const parked = await runtime.deliver(sessionId, { message: "Run the job" });
      expect(parked.status).toBe("parked");
      expect(parked.wakeAt).toBe(clock + 5_000);
      expect(await runtime.scanDueAlarms(clock)).not.toContain(sessionId);
      clock += 5_000;
      expect(await runtime.scanDueAlarms(clock)).toContain(sessionId);
      const woke = await runtime.wake(sessionId);
      expect(woke?.status).toBe("idle");
      expect(woke?.settledTurn?.output).toBe("Job done.");
      expect(stepRuns).toEqual(["fetch"]);
      expect(await runtime.scanDueAlarms(clock)).not.toContain(sessionId);
    });

    it("drains a second tab's hook_received deliveries before releasing", async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let entered!: () => void;
      const started = new Promise<void>((resolve) => (entered = resolve));
      const seen: string[] = [];
      const model = createScriptedModel(async (options, n) => {
        const last = options.prompt.at(-1);
        const content = last?.role === "user" ? last.content : [];
        const said = Array.isArray(content)
          ? content.map((part) => ("text" in part ? part.text : "")).join("")
          : "";
        seen.push(said);
        if (n === 1) {
          entered();
          await gate;
        }
        return `Reply ${n}`;
      }).model;
      const agent = {
        instructions: "Echo.",
        model,
        modelContextWindowTokens: 128_000,
        name: "tabs",
      };
      const sessionId = sid("tabs");
      const tab1 = createWorldAgentRuntime(agent, { world: backend.world });
      const tab2 = createWorldAgentRuntime(agent, { world: backend.world });
      const first = tab1.deliver(sessionId, { message: "from tab 1" });
      await started;
      const queued = await tab2.deliver(sessionId, { message: "from tab 2" });
      expect(queued.queuedOnly).toBe(true);
      release();
      expect((await first).settledTurn?.output).toBe("Reply 1");
      const record = await untilDrained(tab2, sessionId);
      expect(record.deliveredIds).toHaveLength(2);
      expect(seen.some((said) => said.includes("from tab 2"))).toBe(true);
    });

    it("lets exactly one of two competing workers claim a session; the loser is fenced by InBandSupersededError", async () => {
      let modelCalls = 0;
      const agent = {
        instructions: "Echo.",
        model: createScriptedModel(() => `Reply ${++modelCalls}`).model,
        modelContextWindowTokens: 128_000,
        name: "race",
      };
      const sessionId = sid("race");
      const seed = createWorldAgentRuntime(agent, { world: backend.world });
      await seed.deliver(sessionId, { message: "seed" });
      const creates: { readonly inBand: boolean; readonly superseded: boolean }[] = [];
      let claimsIssued = 0;
      let bothClaiming!: () => void;
      const barrier = new Promise<void>((resolve) => (bothClaiming = resolve));
      const counting = (): World => ({
        ...backend.world,
        events: {
          ...backend.world.events,
          create: (async (...args: Parameters<World["events"]["create"]>) => {
            const inBand = args[2]?.inBand === true;
            if (inBand && claimsIssued < 2) {
              claimsIssued += 1;
              if (claimsIssued === 2) bothClaiming();
              await barrier;
            }
            try {
              return await backend.world.events.create(...args);
            } catch (error) {
              creates.push({
                inBand,
                superseded: (error as Error).name === "InBandSupersededError",
              });
              throw error;
            }
          }) as World["events"]["create"],
        },
      });
      const a = createWorldAgentRuntime(agent, { ownerId: "worker-a", world: counting() });
      const b = createWorldAgentRuntime(agent, { ownerId: "worker-b", world: counting() });
      modelCalls = 0;
      const [ra, rb] = await Promise.all([
        a.deliver(sessionId, { message: "A" }),
        b.deliver(sessionId, { message: "B" }),
      ]);
      const record = await untilDrained(seed, sessionId);
      expect(record.deliveredIds).toHaveLength(3);
      expect(modelCalls).toBe(2);
      expect([ra.queuedOnly, rb.queuedOnly].filter(Boolean).length).toBeLessThanOrEqual(1);
      expect(creates.filter((attempt) => attempt.inBand && attempt.superseded)).toHaveLength(1);
    });

    it("fails closed on missing keys and refuses Worlds without the in-band fence", async () => {
      const agent = {
        instructions: "Echo.",
        model: createScriptedModel(() => "ok").model,
        modelContextWindowTokens: 128_000,
        name: "closed",
      };
      const { capabilities: _capabilities, ...unfenced } = backend.world;
      expect(() => createWorldAgentRuntime(agent, { world: unfenced as World })).toThrow(
        /inBandFence/,
      );
      expect(() =>
        createWorldAgentRuntime(agent, { world: { ...backend.world, specVersion: 8 } }),
      ).toThrow(/specVersion >= 9/);
      await expect(
        createWorldAgentRuntime(agent, {
          getEncryptionKeyForRun: async () => undefined,
          requireEncryption: true,
          world: backend.world,
        }).deliver(sid("nokey"), { message: "hi" }),
      ).rejects.toThrow(/requires encryption/);
      const sessionId = sid("lost-key");
      await createWorldAgentRuntime(agent, {
        getEncryptionKeyForRun: keyFor,
        world: backend.world,
      }).deliver(sessionId, { message: "hi" });
      await expect(
        createWorldAgentRuntime(agent, { world: backend.world }).getRecord(sessionId),
      ).rejects.toThrow(/requires encryption/);
      await expect(
        createWorldAgentRuntime(agent, {
          getEncryptionKeyForRun: async () => new Uint8Array(32).fill(1),
          world: backend.world,
        }).getRecord(sessionId),
      ).rejects.toThrow(/Failed to decrypt/);
    });

    it("stores zero plaintext in the raw database when encrypted, and the same scan finds it when not", async () => {
      const run = async (encrypted: boolean) => {
        const secret = `SECRET-${encrypted ? "ENC" : "PLAIN"}-${crypto.randomUUID().slice(0, 8)}`;
        const reply = `REPLY-${secret}`;
        const tool = `TOOL-${secret}`;
        let n = 0;
        const runtime = createWorldAgentRuntime(
          {
            instructions: "Echo secrets.",
            model: createScriptedModel(() =>
              ++n === 1
                ? { toolCall: { id: "s-1", input: { note: secret }, name: "note" } }
                : reply,
            ).model,
            modelContextWindowTokens: 128_000,
            name: "audit",
            tools: {
              note: defineTool({
                description: "Store a note.",
                execute: async ({ note }) => ({ stored: `${tool}:${note.length}` }),
                inputSchema: z.object({ note: z.string() }),
              }),
            },
          },
          { ...(encrypted && { getEncryptionKeyForRun: keyFor }), world: backend.world },
        );
        const sessionId = sid("audit");
        await runtime.deliver(sessionId, { message: `Remember ${secret}` });
        const tab2 = createWorldAgentRuntime(
          { instructions: "x", model: createScriptedModel(() => "ok").model, name: "audit" },
          { ...(encrypted && { getEncryptionKeyForRun: keyFor }), world: backend.world },
        );
        await tab2.deliver(sessionId, { message: `Second ${secret}` });
        expect((await checkedReplay(runtime, sessionId)).lines).not.toHaveLength(0);
        const raw = await backend.rawRows();
        return [secret, reply, tool].map((value) => leaked(raw, value));
      };
      expect(await run(true)).toEqual([false, false, false]);
      expect(await run(false)).toEqual([true, true, true]);
    });

    it("offloads >300 KB payloads to eve-blob streams, sealed when encrypted, and hydrates them", async () => {
      const audit = async (encrypted: boolean) => {
        const secret = `BLOB-SECRET-${encrypted ? "ENC" : "PLAIN"}-${crypto.randomUUID().slice(0, 8)}`;
        const big = `${secret}:${"x".repeat(320_000)}`;
        const prompts: string[] = [];
        const agent = () => ({
          instructions: "Fetch big things.",
          model: createScriptedModel((options, n) => {
            prompts.push(JSON.stringify(options.prompt));
            return n === 1
              ? { toolCall: { id: "big-1", input: {}, name: "fetch_big" } }
              : `Got ${prompts.at(-1)!.includes(secret) ? "it" : "nothing"}.`;
          }).model,
          modelContextWindowTokens: 1_000_000,
          name: "blob",
          tools: {
            fetch_big: defineTool({
              description: "Fetch a big document.",
              execute: async () => big,
              inputSchema: z.object({}),
            }),
          },
        });
        const options = {
          ...(encrypted && { getEncryptionKeyForRun: keyFor }),
          world: backend.world,
        };
        const sessionId = sid("blob");
        const first = await createWorldAgentRuntime(agent(), options).deliver(sessionId, {
          message: `Fetch it. ${"y".repeat(300_000)}`,
        });
        expect(first.settledTurn?.output).toBe("Got it.");
        const reopened = createWorldAgentRuntime(agent(), options);
        const second = await reopened.deliver(sessionId, { message: "Still there?" });
        expect(second.settledTurn?.output).toBe("Got it.");
        const runId = (await reopened.runIdOf(sessionId))!;
        const blobs = (await backend.world.streams.list(runId)).filter((stream) =>
          stream.startsWith("eve-blob-"),
        );
        expect(blobs.length).toBeGreaterThan(0);
        expect((await checkedReplay(reopened, sessionId)).violations).toEqual([]);
        return (await backend.rawRows()).includes(Buffer.from(secret));
      };
      expect(await audit(true)).toBe(false);
      expect(await audit(false)).toBe(true);
    }, 60_000);

    it("stamps run_created flags and deploymentId and marks the World run completed on end()", async () => {
      const runtime = createWorldAgentRuntime(
        {
          instructions: "Echo.",
          model: createScriptedModel(["Hello."]).model,
          modelContextWindowTokens: 128_000,
          name: "world-lifecycle",
        },
        { world: backend.world },
      );
      const sessionId = mintWorldRunId(backend.world);
      await runtime.deliver(sessionId, { message: "Hi" });
      const runId = (await runtime.runIdOf(sessionId))!;
      expect(runId).toBe(sessionId);
      const runBeforeEnd = await backend.world.runs.get(runId, { resolveData: "none" });
      expect(runBeforeEnd.deploymentId).toBe(await backend.world.getDeploymentId());
      expect(runBeforeEnd.executionContext).toMatchObject({
        eventLimitExempt: true,
        skipStartupRecovery: true,
      });

      await runtime.end(sessionId);
      const runAfterEnd = await backend.world.runs.get(runId, { resolveData: "none" });
      expect(runAfterEnd.status).toBe("completed");
      const recordAfterEnd = await runtime.getRecord(sessionId);
      expect(recordAfterEnd?.sessionId).toBe(sessionId);

      const coldRuntime = createWorldAgentRuntime(
        {
          instructions: "Echo.",
          model: createScriptedModel([]).model,
          modelContextWindowTokens: 128_000,
          name: "world-lifecycle",
        },
        { world: backend.world },
      );
      expect((await coldRuntime.getRecord(sessionId))?.sessionId).toBe(sessionId);
    });
  });
}

backendSuite("@workflow/world-local (SQLite)", async () =>
  openLocalWorldBackend("eve-world-actor-"),
);
backendSuite("@workflow/world-postgres (PGlite)", openPostgresWorldBackend);
