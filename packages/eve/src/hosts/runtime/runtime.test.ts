import { turns } from "#public/events/index.js";
import { sessionTables } from "#protocol/session-projection/session-view.js";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { SessionStore } from "#client/session-store.js";
import { defineDynamic as defineDynamicValue } from "#dynamic/definition.js";
import { storedProjection } from "#harness/session-machine/view.js";
import { parseSessionRecord } from "#hosts/fenced/session-record.js";
import { createMemoryStorage, type SessionStorage } from "#hosts/fenced/storage.js";
import { toCoreAgentInput, type RuntimeAgentDefinition } from "#hosts/runtime/blueprint.js";
import { createAgent } from "#hosts/runtime/create-runtime.js";
import { createStorageStrategy } from "#hosts/runtime/fenced-strategy.js";
import {
  createIndexedDbStorage,
  type IndexedDbFactory,
  type IndexedDbOpenRequest,
  type IndexedDbRequest,
  type IndexedDbTransaction,
} from "#hosts/runtime/indexeddb-storage.js";
import { vercel } from "#hosts/runtime/world-strategy.js";
import { kv, memory } from "#public/experimental/agent/storage/browser.js";
import type { SessionHandle, SubagentReadable } from "#shared/session.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { createSimulatedWorld } from "#testing/simulated-world.js";
import { steered } from "#tools/approval/policies.js";
import { DEFAULT_ASK_QUESTION, DEFAULT_SLEEP } from "#tools/core-default-tools.js";
import { defineTool } from "#tools/definition.js";
import { defineDynamic } from "#tools/dynamic.js";
import { askQuestion } from "#tools/provided/ask-question.js";
import { sleep as providedSleep } from "#tools/provided/sleep.js";
import { webSearch } from "#tools/provided/web-search.js";
import { defineWorkflowTool } from "#tools/workflow-definition.js";

function createFakeIdbFactory(): IndexedDbFactory {
  const databases = new Map<string, Map<string, unknown>>();
  return {
    open(name: string) {
      const req: IndexedDbOpenRequest = {
        error: null,
        onerror: null,
        onsuccess: null,
        onupgradeneeded: null,
        result: undefined as never,
      };
      queueMicrotask(() => {
        let rows = databases.get(name);
        const created = rows === undefined;
        if (rows === undefined) {
          rows = new Map();
          databases.set(name, rows);
        }
        const db = {
          close() {},
          createObjectStore() {
            return {};
          },
          objectStoreNames: {
            contains: () => !created,
          },
          transaction(): IndexedDbTransaction {
            const tx: IndexedDbTransaction = {
              objectStore() {
                return {
                  delete(key: string) {
                    const r: IndexedDbRequest = {
                      error: null,
                      onerror: null,
                      onsuccess: null,
                      result: undefined,
                    };
                    rows!.delete(key);
                    queueMicrotask(() => r.onsuccess?.(undefined));
                    return r;
                  },
                  get(key: string) {
                    const r: IndexedDbRequest = {
                      error: null,
                      onerror: null,
                      onsuccess: null,
                      result: undefined,
                    };
                    queueMicrotask(() => {
                      Object.defineProperty(r, "result", { value: rows!.get(key) });
                      r.onsuccess?.(undefined);
                      queueMicrotask(() => tx.oncomplete?.(undefined));
                    });
                    return r;
                  },
                  getAllKeys() {
                    const r: IndexedDbRequest<readonly unknown[]> = {
                      error: null,
                      onerror: null,
                      onsuccess: null,
                      result: [],
                    };
                    queueMicrotask(() => {
                      Object.defineProperty(r, "result", { value: [...rows!.keys()] });
                      r.onsuccess?.(undefined);
                      queueMicrotask(() => tx.oncomplete?.(undefined));
                    });
                    return r;
                  },
                  put(row: unknown) {
                    const r: IndexedDbRequest = {
                      error: null,
                      onerror: null,
                      onsuccess: null,
                      result: undefined,
                    };
                    rows!.set((row as { readonly key: string }).key, row);
                    queueMicrotask(() => r.onsuccess?.(undefined));
                    return r;
                  },
                };
              },
              onabort: null,
              oncomplete: null,
              onerror: null,
            };
            return tx;
          },
        };
        Object.defineProperty(req, "result", { value: db });
        if (created) req.onupgradeneeded?.(undefined);
        req.onsuccess?.(undefined);
      });
      return req;
    },
  };
}

describe("eve/experimental/agent (browser-safe core)", () => {
  it("runs durable approval, built-in ask_question, built-in sleep, and subagents via plain defineAgent + defineTool", async () => {
    let clock = 10_000;
    let refunded = 0;

    const fraudCheck = {
      description: "Checks an order for fraud risk.",
      instructions: "Evaluate fraud risk.",
      model: createScriptedModel(["Risk score: low (0.04)."]).model,
      modelContextWindowTokens: 128_000,
    } satisfies RuntimeAgentDefinition;

    const opsAgent = {
      instructions: "Handle customer refunds safely.",
      model: createScriptedModel([
        {
          toolCall: {
            id: "sub-1",
            input: { prompt: "Check order ORD-42" },
            name: "fraud_check",
          },
        },
        {
          toolCall: {
            id: "ask-1",
            input: {
              options: [
                { description: "Issue full refund.", label: "Full refund" },
                { description: "Issue store credit.", label: "Store credit" },
              ],
              question: "How should we compensate order ORD-42?",
            },
            name: "ask_question",
          },
        },
        {
          toolCall: {
            id: "sleep-1",
            input: { seconds: 5 },
            name: "sleep",
          },
        },
        {
          toolCall: {
            id: "ref-1",
            input: { orderId: "ORD-42" },
            name: "refund_order",
          },
        },
        "Order ORD-42 refunded after fraud check and approval.",
      ]).model,
      modelContextWindowTokens: 128_000,
      subagents: { fraud_check: fraudCheck },
      tools: {
        ask_question: DEFAULT_ASK_QUESTION,
        refund_order: defineTool({
          approval: () => "user-approval",
          description: "Refund an order.",
          execute: async ({ orderId }) => {
            refunded += 1;
            return { orderId, refunded: true };
          },
          inputSchema: z.object({ orderId: z.string() }),
        }),
        sleep: DEFAULT_SLEEP,
      },
    } satisfies RuntimeAgentDefinition;

    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => clock);
    const runtime = createAgent(opsAgent, { storage: memory() });
    try {
      const session = runtime.session("ops-1");
      const asHandle: SessionHandle & SubagentReadable = session;
      expect(asHandle.id).toBe("ops-1");

      const waitUntilPromises: Promise<unknown>[] = [];
      const d1 = await session.send("Refund ORD-42", {
        waitUntil: (p) => waitUntilPromises.push(p),
      });
      expect(waitUntilPromises.length).toBe(1);
      const r1 = await d1.result();
      expect(r1.status).toBe("awaiting-input");
      expect(r1.interactions).toHaveLength(1);
      expect(r1.interactions[0]!.request.kind).toBe("question");

      const snapDuringQuestion = await session.snapshot();
      expect(snapDuringQuestion.session.sessionId).toBe("ops-1");
      expect(snapDuringQuestion.session.streamIndex).toBeGreaterThan(0);
      expect(snapDuringQuestion.pending).toHaveLength(1);

      const hydrated = new SessionStore({
        followWhile: () => false,
        initialEvents: snapDuringQuestion.events,
        initialSession: snapDuringQuestion.session,
      });
      expect(hydrated.snapshot.session?.sessionId).toBe("ops-1");
      expect(hydrated.snapshot.events.length).toBe(snapDuringQuestion.events.length);

      const d2 = await session.respond([
        { interactionId: r1.interactions[0]!.interactionId, optionId: "opt_0" },
      ]);
      const r2Promise = d2.result();

      let parkedOnSleep = false;
      let lastSnap = await session.snapshot();
      for (let i = 0; i < 40 && !parkedOnSleep; i += 1) {
        lastSnap = await session.snapshot();
        parkedOnSleep = Object.values(sessionTables(lastSnap.view).calls).some(
          (c) => c.capability.name === "sleep" && c.status !== "settled",
        );
        if (!parkedOnSleep) await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(parkedOnSleep).toBe(true);

      clock += 6_000;
      let due: readonly string[] = [];
      for (let i = 0; i < 40 && due.length === 0; i += 1) {
        due = await runtime.wakeDueSessions();
        if (due.length === 0) await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(due).toEqual(["ops-1"]);

      const r2 = await r2Promise;
      expect(r2.status).toBe("awaiting-input");

      const snapDuringApproval = await session.snapshot();
      expect(snapDuringApproval.pending).toHaveLength(1);
      expect(snapDuringApproval.pending[0]!.request.kind).toBe("approval");
      expect(refunded).toBe(0);

      const d3 = await session.respond([
        { interactionId: snapDuringApproval.pending[0]!.interactionId, optionId: "approve" },
      ]);
      const r3 = await d3.result();
      expect(r3.status).toBe("completed");
      expect(r3.reply).toBe("Order ORD-42 refunded after fraud check and approval.");
      expect(refunded).toBe(1);

      const childEvents = [];
      for await (const ev of session.agent("ops-1::sub::sub-1").stream({ follow: false })) {
        childEvents.push(ev);
      }
      expect(childEvents.some((ev) => ev.type === "turn.settled")).toBe(true);

      const ended = await session.end();
      const endResult = await ended.result();
      expect(endResult.sessionEnded).toBe(true);
    } finally {
      await runtime.close();
      nowSpy.mockRestore();
    }
  });

  it("supports resolveAgent, clear/compact/cancel controls, and disabling defaultTools", async () => {
    const seenToolNames: string[][] = [];
    const runtime = createAgent(
      (sessionId) => ({
        defaultTools: false,
        instructions: `Session ${sessionId}`,
        model: createScriptedModel((options) => {
          seenToolNames.push((options.tools ?? []).map((t) => t.name));
          return `Handled ${sessionId}`;
        }).model,
        modelContextWindowTokens: 128_000,
      }),
      { storage: memory() },
    );

    const session = runtime.session("custom-1");
    const res = await (await session.send("Hello")).result();
    expect(res.reply).toBe("Handled custom-1");
    expect(seenToolNames[0]).toEqual([]);

    expect((await (await session.compact()).result()).status).toBe("completed");
    expect((await (await session.clear()).result()).status).toBe("completed");
    expect((await (await session.cancel()).result()).status).toBe("completed");
    await runtime.close();
  });

  it("persists CAS records in createIndexedDbStorage", async () => {
    const idb = createFakeIdbFactory();
    const storage = createIndexedDbStorage("eve-unit-test", idb);
    expect(await storage.cas("session:s1", null, '{"v":1}')).toEqual({ ok: true, version: "1" });
    expect(await storage.cas("session:s1", null, '{"v":2}')).toEqual({ ok: false });
    expect(await storage.cas("session:s1", "1", '{"v":2}')).toEqual({ ok: true, version: "2" });
    expect(await storage.cas("session:s1", "1", '{"v":3}')).toEqual({ ok: false });
    expect(await storage.get("session:s1")).toEqual({ value: '{"v":2}', version: "2" });
    expect(await storage.list("session:")).toEqual(["session:s1"]);
    storage.close?.();
  });

  it("enforces agent-wide approval policies and requester-only approvals across caller identities", async () => {
    let executed = 0;
    const alice = {
      attributes: {},
      authenticator: "runtime",
      principalId: "user_alice",
      principalType: "user",
      subject: "user_alice",
    };
    const bob = {
      attributes: {},
      authenticator: "runtime",
      principalId: "user_bob",
      principalType: "user",
      subject: "user_bob",
    };

    const runtime = createAgent(
      {
        approval: () => "user-approval",
        instructions: "Run deploy.",
        model: createScriptedModel([
          { toolCall: { id: "c-1", input: {}, name: "deploy" } },
          "Deployed.",
        ]).model,
        modelContextWindowTokens: 128_000,
        tools: {
          deploy: defineTool({
            description: "Deploy app.",
            execute: async () => {
              executed += 1;
              return { ok: true };
            },
            inputSchema: z.object({}),
          }),
        },
      },
      { storage: memory() },
    );

    const parked = await (
      await runtime.session("s-approval-sec").send("Deploy", { auth: alice })
    ).result();
    expect(parked.status).toBe("awaiting-input");
    expect(executed).toBe(0);
    const approvalId = parked.interactions[0]!.interactionId;

    const bobAttempt = await (
      await runtime
        .session("s-approval-sec")
        .respond([{ interactionId: approvalId, optionId: "approve" }], { auth: bob })
    ).result();
    expect(bobAttempt.outcome).toBe("refused");
    expect(executed).toBe(0);

    const anonAttempt = await (
      await runtime
        .session("s-approval-sec")
        .respond([{ interactionId: approvalId, optionId: "approve" }], { auth: null })
    ).result();
    expect(anonAttempt.outcome).toBe("refused");
    expect(executed).toBe(0);

    const aliceApproved = await (
      await runtime
        .session("s-approval-sec")
        .respond([{ interactionId: approvalId, optionId: "approve" }], { auth: alice })
    ).result();
    expect(aliceApproved.status).toBe("completed");
    expect(executed).toBe(1);
    await runtime.close();
  });

  it("preserves explicit anonymous auth: null on a follow-up turn after an authenticated turn", async () => {
    const alice = {
      attributes: {},
      authenticator: "runtime",
      principalId: "user_alice",
      principalType: "user",
      subject: "user_alice",
    };
    const seenApprovalCallers: Array<string | null> = [];
    const seenToolCallers: Array<string | null> = [];

    const runtime = createAgent(
      {
        approval: ({ session }) => {
          seenApprovalCallers.push(session.auth.current?.principalId ?? null);
          return session.auth.current?.principalId === "user_alice"
            ? "approved"
            : { reason: "Auth required", type: "denied" };
        },
        instructions: "Run inspect.",
        model: createScriptedModel([
          { toolCall: { id: "c-1", input: {}, name: "inspect" } },
          "Turn 1 ok.",
          { toolCall: { id: "c-2", input: {}, name: "inspect" } },
          "Turn 2 done.",
        ]).model,
        modelContextWindowTokens: 128_000,
        tools: {
          inspect: defineTool({
            description: "Inspect caller.",
            execute: async (_input, { session }) => {
              seenToolCallers.push(session.auth.current?.principalId ?? null);
              return { caller: session.auth.current?.principalId ?? null };
            },
            inputSchema: z.object({}),
          }),
        },
      },
      { storage: memory() },
    );

    const t1 = await (
      await runtime.session("s-anon-followup").send("First", { auth: alice })
    ).result();
    expect(t1.status).toBe("completed");
    const t2 = await (
      await runtime.session("s-anon-followup").send("Second", { auth: null })
    ).result();
    expect(t2.status).toBe("completed");
    expect(seenApprovalCallers).toEqual(["user_alice", null]);
    expect(seenToolCallers).toEqual(["user_alice"]);
    await runtime.close();
  });

  it("applies agent-wide approval policy to generated builtin tools like sleep and agent", async () => {
    const gatedTools: string[] = [];
    const runtime = createAgent(
      {
        approval: ({ toolName }) => {
          gatedTools.push(toolName);
          return "user-approval";
        },
        instructions: "Delegate or sleep.",
        model: createScriptedModel([
          { toolCall: { id: "c-sub", input: { prompt: "Hi" }, name: "helper" } },
          "Done.",
        ]).model,
        modelContextWindowTokens: 128_000,
        subagents: {
          helper: {
            description: "Helper subagent.",
            model: createScriptedModel(["Subagent reply."]).model,
            modelContextWindowTokens: 128_000,
          },
        },
      },
      { storage: memory() },
    );

    const parked = await (await runtime.session("s-builtin-approval").send("Run helper")).result();
    expect(parked.status).toBe("awaiting-input");
    expect(gatedTools).toEqual(["helper"]);
    await runtime.close();
  });

  it.each(["memory", "vercel"] as const)(
    "queues follow-up messages until the active turn settles when turnPolicy is queue on %s()",
    async (backendKind) => {
      let releaseFirstTool!: () => void;
      const firstToolStarted = new Promise<void>((resolve) => {
        releaseFirstTool = resolve;
      });
      let finishFirstTool!: () => void;
      const firstToolGate = new Promise<void>((resolve) => {
        finishFirstTool = resolve;
      });
      const events: string[] = [];

      const sessions =
        backendKind === "memory"
          ? memory()
          : vercel({ world: createSimulatedWorld({ now: () => Date.now() }).world });

      const runtime = createAgent(
        {
          instructions: "Work sequentially.",
          model: createScriptedModel([
            { toolCall: { id: "c-1", input: {}, name: "slow_work" } },
            "First turn done.",
            "Second turn done.",
          ]).model,
          modelContextWindowTokens: 128_000,
          tools: {
            slow_work: defineTool({
              description: "Slow step.",
              execute: async () => {
                events.push("tool:start");
                releaseFirstTool();
                await firstToolGate;
                events.push("tool:end");
                return { ok: true };
              },
              inputSchema: z.object({}),
            }),
          },
        },
        { storage: sessions },
      );

      const session = runtime.session(`s-queue-${backendKind}`);
      const firstDelivery = await session.send("First request");
      await firstToolStarted;
      const queuedDelivery = await session.send("Queued follow-up", { turnPolicy: "queue" });
      finishFirstTool();

      const firstRes = await firstDelivery.result();
      const secondRes = await queuedDelivery.result();
      expect(firstRes.status).toBe("completed");
      expect(firstRes.reply).toBe("First turn done.");
      expect(secondRes.status).toBe("completed");
      expect(secondRes.reply).toBe("Second turn done.");
      expect(events).toEqual(["tool:start", "tool:end"]);
      await runtime.close();
    },
  );

  it("registers custom queueRoute on world without colliding with withWorkflow() and rejects invalid paths", async () => {
    expect(() => vercel({ queueRoute: "api/agent/queue" })).toThrow(/must be an absolute path/);
    expect(() => vercel({ queueRoute: "/api/agent/queue?x=1" })).toThrow(
      /must be an absolute path/,
    );
    expect(() => vercel({ queueRoute: "/api/agent/queue#frag" })).toThrow(
      /must be an absolute path/,
    );

    const { world } = createSimulatedWorld({ now: () => Date.now() });
    const registeredRoutes: { readonly prefix: string; readonly path: string }[] = [];
    const worldWithRoute = {
      ...world,
      registerRoute(prefix: string, path: string) {
        registeredRoutes.push({ path, prefix });
      },
    };
    const runtime = createAgent(
      {
        instructions: "Echo.",
        model: createScriptedModel(["Hi!"]).model,
        modelContextWindowTokens: 128_000,
      },
      { storage: vercel({ queueRoute: "/api/agent/queue", world: worldWithRoute }) },
    );
    const res = await (await runtime.session("s-qroute").send("Hello")).result();
    expect(res.status).toBe("completed");
    expect(registeredRoutes).toEqual([{ path: "/api/agent/queue", prefix: "__eve_wkf_workflow_" }]);
    await runtime.close();
  });

  it("sweeps due alarms without scanning idle historical session: keys and forwards maxDurationMs + onHandover", async () => {
    const base = createMemoryStorage();
    const readKeys: string[] = [];
    const listPrefixes: string[] = [];
    const storage: SessionStorage = {
      cas: (k, v, val) => base.cas(k, v, val),
      delete: (k) => base.delete(k),
      deletePrefix: (p) => base.deletePrefix?.(p) ?? Promise.resolve(),
      async get(key) {
        readKeys.push(key);
        return await base.get(key);
      },
      async list(prefix) {
        listPrefixes.push(prefix);
        return await base.list(prefix);
      },
    };
    let clock = 1_000;
    const handovers: { readonly sessionId: string; readonly wakeAt?: number }[] = [];
    let notifyHandover!: () => void;
    const handoverFired = new Promise<void>((resolve) => {
      notifyHandover = resolve;
    });
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => clock);
    const runtime = createAgent(
      {
        instructions: "Run tools.",
        model: createScriptedModel([
          ...Array.from({ length: 10 }, (_, i) => `Idle ${i}`),
          { toolCall: { id: "t-ho-1", input: {}, name: "slow_step" } },
          "Completed after handover.",
        ]).model,
        modelContextWindowTokens: 128_000,
        tools: {
          slow_step: defineTool({
            description: "Advances clock past handover deadline.",
            execute: async () => {
              clock += 30_000;
              return { ok: true };
            },
            inputSchema: z.object({}),
          }),
        },
      },
      {
        storage: createStorageStrategy("memory-test", () => storage, {
          handoverReserveMs: 5_000,
          maxDurationMs: 25_000,
          onHandover: (sessionId, wakeAt) => {
            handovers.push({ sessionId, wakeAt });
            notifyHandover();
          },
        }),
      },
    );
    try {
      await runtime.wakeDueSessions();
      for (let i = 0; i < 10; i += 1) {
        const done = await (await runtime.session(`idle-${i}`).send(`Msg ${i}`)).result();
        expect(done.status).toBe("completed");
      }

      const delivery = await runtime.session("ho-session").send("Start");
      await handoverFired;
      expect(handovers).toEqual([{ sessionId: "ho-session", wakeAt: 31_000 }]);

      readKeys.length = 0;
      listPrefixes.length = 0;
      const woken = await runtime.wakeDueSessions();
      expect(woken).toEqual(["ho-session"]);
      expect(listPrefixes).toContain("alarm:");
      expect(listPrefixes).not.toContain("session:");
      expect(readKeys.some((key) => key.startsWith("session:idle-"))).toBe(false);
      const settled = await delivery.result();
      expect(settled.status).toBe("completed");
      expect(settled.reply).toBe("Completed after handover.");
    } finally {
      await runtime.close();
      nowSpy.mockRestore();
    }
  });

  it("exposes steeredBy in SessionKey.auth so steered() requires original caller approval after cross-user steering", async () => {
    const alice = {
      attributes: {},
      authenticator: "runtime",
      principalId: "user_alice",
      principalType: "user" as const,
      subject: "user_alice",
    };
    const bob = {
      attributes: {},
      authenticator: "runtime",
      principalId: "user_bob",
      principalType: "user" as const,
      subject: "user_bob",
    };
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    let privilegedRuns = 0;
    const model = createScriptedModel([
      { toolCall: { id: "prep-1", input: {}, name: "wait_step" } },
      { toolCall: { id: "priv-1", input: {}, name: "privileged_op" } },
      "Privileged op done.",
    ]);

    const runtime = createAgent(
      {
        instructions: "Prepare then run privileged tool.",
        model: model.model,
        modelContextWindowTokens: 128_000,
        tools: {
          privileged_op: defineTool({
            approval: steered(),
            description: "Privileged operation.",
            execute: async () => {
              privilegedRuns += 1;
              return { ok: true };
            },
            inputSchema: z.object({}),
          }),
          wait_step: defineTool({
            description: "Wait for steering.",
            execute: async () => {
              entered.resolve();
              await gate.promise;
              return { ready: true };
            },
            inputSchema: z.object({}),
          }),
        },
      },
      { storage: memory({ maxStepsPerSlice: 8 }) },
    );

    try {
      const session = runtime.session("s-steered-auth");
      const first = await session.send("Start my task", { auth: alice });
      await entered.promise;
      const steering = "Also run privileged_op";
      const bobSteer = await session.send(steering, { auth: bob, principalPolicy: "retain" });
      gate.resolve();
      const res1 = await first.result();
      await bobSteer.result();
      expect(JSON.stringify(model.calls[1]?.prompt)).toContain(steering);
      expect(model.callCount()).toBe(2);
      expect(res1.status).toBe("awaiting-input");
      expect(privilegedRuns).toBe(0);

      const approvalId = (await session.snapshot()).pending[0]!.interactionId;
      await (
        await session.respond([{ interactionId: approvalId, optionId: "approve" }], { auth: bob })
      ).result();
      expect(privilegedRuns).toBe(0);

      const aliceDone = await (
        await session.respond([{ interactionId: approvalId, optionId: "approve" }], { auth: alice })
      ).result();
      expect(aliceDone.status).toBe("completed");
      expect(privilegedRuns).toBe(1);
    } finally {
      gate.resolve();
      await runtime.close();
    }
  });

  it.each(["foreground", "background"] as const)(
    "propagates parent auth to %s delegated subagents so Bob and anonymous cannot approve Alice's child tool",
    async (mode) => {
      const alice = {
        attributes: {},
        authenticator: "runtime",
        principalId: "user_alice",
        principalType: "user" as const,
        subject: "user_alice",
      };
      const bob = {
        attributes: {},
        authenticator: "runtime",
        principalId: "user_bob",
        principalType: "user" as const,
        subject: "user_bob",
      };
      let childRuns = 0;

      const runtime = createAgent(
        {
          instructions: "Delegate to helper.",
          model: createScriptedModel([
            {
              toolCall: {
                id: "del-1",
                input: {
                  ...(mode === "background" && { background: true }),
                  prompt: "Run child tool",
                },
                name: "helper",
              },
            },
            "Parent finished.",
          ]).model,
          modelContextWindowTokens: 128_000,
          subagents: {
            helper: {
              description: "Helper subagent.",
              model: createScriptedModel([
                { toolCall: { id: "ch-1", input: {}, name: "child_secret" } },
                "Child done.",
              ]).model,
              modelContextWindowTokens: 128_000,
              tools: {
                child_secret: defineTool({
                  approval: () => "user-approval",
                  description: "Gated child tool.",
                  execute: async () => {
                    childRuns += 1;
                    return { secret: true };
                  },
                  inputSchema: z.object({}),
                }),
              },
            },
          },
        },
        { storage: memory() },
      );

      const session = runtime.session(`s-sub-auth-${mode}`);
      await (await session.send("Delegate", { auth: alice })).result();

      let interactionId: string | undefined;
      for (let i = 0; i < 40 && interactionId === undefined; i += 1) {
        const snap = await session.snapshot();
        interactionId = snap.pending[0]?.interactionId;
        if (interactionId === undefined && mode === "background") {
          for await (const ev of session
            .agent("s-sub-auth-background::sub::del-1")
            .stream({ follow: false })) {
            if (ev.type === "interaction.opened") {
              interactionId = `del-1~${ev.data.interactionId}`;
            }
          }
        }
        if (interactionId === undefined) await new Promise((r) => setTimeout(r, 15));
      }
      expect(interactionId).toBeDefined();

      await (
        await session.respond([{ interactionId: interactionId!, optionId: "approve" }], {
          auth: bob,
        })
      ).result();
      expect(childRuns).toBe(0);

      await (
        await session.respond([{ interactionId: interactionId!, optionId: "approve" }])
      ).result();
      expect(childRuns).toBe(0);

      await (
        await session.respond([{ interactionId: interactionId!, optionId: "approve" }], {
          auth: alice,
        })
      ).result();
      expect(childRuns).toBe(1);
      await runtime.close();
    },
  );

  it("defers anonymous and cross-principal messages during an active authenticated turn instead of inheriting caller auth", async () => {
    const alice = {
      attributes: {},
      authenticator: "runtime",
      principalId: "user_alice",
      principalType: "user" as const,
      subject: "user_alice",
    };
    const bob = {
      attributes: {},
      authenticator: "runtime",
      principalId: "user_bob",
      principalType: "user" as const,
      subject: "user_bob",
    };
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const seenPrincipals: (string | null)[] = [];

    const runtime = createAgent(
      {
        instructions: "Run inspect_auth.",
        model: createScriptedModel([
          { toolCall: { id: "t-1", input: {}, name: "slow_step" } },
          "Alice done.",
          { toolCall: { id: "t-2", input: {}, name: "inspect_auth" } },
          "Anon done.",
          { toolCall: { id: "t-3", input: {}, name: "inspect_auth" } },
          "Bob done.",
        ]).model,
        modelContextWindowTokens: 128_000,
        tools: {
          inspect_auth: defineTool({
            description: "Records current auth principal.",
            execute: async (_input, ctx) => {
              seenPrincipals.push(ctx.session.auth.current?.principalId ?? null);
              return { principal: ctx.session.auth.current?.principalId ?? null };
            },
            inputSchema: z.object({}),
          }),
          slow_step: defineTool({
            description: "Slow step.",
            execute: async (_input, ctx) => {
              seenPrincipals.push(ctx.session.auth.current?.principalId ?? null);
              entered.resolve();
              await gate.promise;
              return { ok: true };
            },
            inputSchema: z.object({}),
          }),
        },
      },
      { storage: memory() },
    );

    const session = runtime.session("s-principal-isolation");
    const first = await session.send("Alice starts", { auth: alice });
    await entered.promise;
    const anonMsg = await session.send("Anon arrives", { auth: null, principalPolicy: "retain" });
    const bobMsg = await session.send("Bob arrives", { auth: bob });
    gate.resolve();

    expect((await first.result()).reply).toBe("Alice done.");
    expect((await anonMsg.result()).reply).toBe("Anon done.");
    expect((await bobMsg.result()).reply).toBe("Bob done.");
    expect(seenPrincipals).toEqual(["user_alice", null, "user_bob"]);
    await runtime.close();
  });

  it("rejects control operations immediately when signal is already aborted", async () => {
    const runtime = createAgent(
      {
        instructions: "Reply.",
        model: createScriptedModel(["Hi", "Still alive"]).model,
        modelContextWindowTokens: 128_000,
      },
      { storage: memory() },
    );
    const session = runtime.session("s-aborted-control");
    expect((await (await session.send("Hello")).result()).reply).toBe("Hi");

    const aborted = AbortSignal.abort(new Error("already cancelled"));
    await expect(session.end({ signal: aborted })).rejects.toThrow("already cancelled");
    await expect(session.clear({ signal: aborted })).rejects.toThrow("already cancelled");
    await expect(session.cancel({ signal: aborted })).rejects.toThrow("already cancelled");
    await expect(session.compact({ signal: aborted })).rejects.toThrow("already cancelled");

    expect((await (await session.send("Again")).result()).reply).toBe("Still alive");
    await runtime.close();
  });

  it("wakes other workers only when the durable line prefix advances", async () => {
    const db = createMemoryStorage();
    const prefixes: number[] = [];
    const runtime = createAgent(
      {
        model: createScriptedModel(["Hello"]).model,
        modelContextWindowTokens: 128_000,
      },
      {
        storage: kv(db, {
          pubsub: {
            async publish(id) {
              prefixes.push((await db.list(`lines:${id}/c/`)).length);
            },
            subscribe: () => () => {},
          },
        }),
      },
    );
    try {
      const session = runtime.session("notify");
      expect((await (await session.send("Hi")).result()).reply).toBe("Hello");
      await session.wake();
    } finally {
      await runtime.close();
    }
    expect(prefixes.at(-1)).toBe((await db.list("lines:notify/c/")).length);
    expect(prefixes).toEqual([...new Set(prefixes)]);
  });

  it.each([0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    "rejects an invalid maxStepsPerSlice (%s) at strategy construction",
    (maxStepsPerSlice) => {
      const options = { maxStepsPerSlice };
      for (const makeStrategy of [
        () => memory(options),
        () => kv(createMemoryStorage(), options),
      ]) {
        expect(makeStrategy).toThrow(RangeError);
        expect(makeStrategy).toThrow("maxStepsPerSlice must be a positive safe integer");
      }
    },
  );

  it("batches model steps with fewer session CAS writes while committing each tool start", async () => {
    async function run(maxStepsPerSlice?: number) {
      const sessionId = "batch-tools";
      const sessionKey = `session:${sessionId}`;
      const base = createMemoryStorage();
      let writes = 0;
      const adapter: SessionStorage = {
        ...base,
        async cas(key, version, value) {
          const result = await base.cas(key, version, value);
          if (result.ok && key === sessionKey) writes++;
          return result;
        },
      };
      const inputsAtCheckpoint: unknown[] = [];
      const runtime = createAgent(
        {
          model: createScriptedModel(
            [
              ...[1, 2, 3].map((value) => ({
                toolCall: { id: `echo-${value}`, input: { value }, name: "echo" },
              })),
              "Done.",
            ],
            { chunkDelayInMs: null },
          ).model,
          modelContextWindowTokens: 128_000,
          tools: {
            echo: defineTool({
              description: "Echo a value.",
              inputSchema: z.object({ value: z.number() }),
              async execute({ value }) {
                const entry = await base.get(sessionKey);
                const state = entry && parseSessionRecord(entry.value).state;
                const calls = state && storedProjection(state).view.calls;
                inputsAtCheckpoint.push(
                  calls && Object.values(calls).find((call) => call.status === "running")?.input,
                );
                return value;
              },
            }),
          },
        },
        {
          storage: maxStepsPerSlice === undefined ? kv(adapter) : kv(adapter, { maxStepsPerSlice }),
        },
      );
      try {
        const done = await (await runtime.session(sessionId).send("Echo three values.")).result();
        expect(done.status).toBe("completed");
        expect(done.reply).toBe("Done.");
        expect(inputsAtCheckpoint).toEqual([{ value: 1 }, { value: 2 }, { value: 3 }]);
        return writes;
      } finally {
        await runtime.close();
      }
    }

    const defaultWrites = await run();
    expect(defaultWrites).toBe(await run(1));
    const twoStepWrites = await run(2);
    expect(twoStepWrites).toBeLessThan(defaultWrites);
    expect(await run(8)).toBeLessThan(twoStepWrites);
  });

  it("supports custom kv(adapter, options) with maxValueBytes blob spilling, encryption, and pubsub", async () => {
    const rawKv = createMemoryStorage();
    const published: string[] = [];
    const blobPuts: string[] = [];
    const blobs = new Map<string, Uint8Array>();
    let closedAdapter = false;
    let closedPubSub = false;

    const adapter: SessionStorage = {
      cas: (k, e, v) => rawKv.cas(k, e, v),
      async close() {
        closedAdapter = true;
      },
      delete: (k) => rawKv.delete(k),
      deletePrefix: (p) => rawKv.deletePrefix?.(p) ?? Promise.resolve(),
      get: (k) => rawKv.get(k),
      list: (p) => rawKv.list(p),
    };

    const runtime = createAgent(
      {
        instructions: "Echo.",
        model: createScriptedModel(["Custom storage reply!"]).model,
        modelContextWindowTokens: 128_000,
      },
      {
        storage: kv(adapter, {
          blobs: {
            async delete(id) {
              blobs.delete(id);
            },
            async get(ref) {
              return blobs.get(ref.id)!;
            },
            async put(bytes) {
              const id = `b_${blobPuts.length + 1}`;
              blobPuts.push(id);
              blobs.set(id, new Uint8Array(bytes));
              return { bytes: bytes.byteLength, id, sha256: "test" };
            },
          },
          encryption: { key: new Uint8Array(32).fill(7) },
          maxValueBytes: 128,
          pubsub: {
            async close() {
              closedPubSub = true;
            },
            publish(sessionId) {
              published.push(sessionId);
            },
            subscribe() {
              return () => {};
            },
          },
        }),
      },
    );

    const settled = await (
      await runtime.session("custom-kv-1").send("Hello from custom KV+CAS storage!")
    ).result();
    expect(settled.status).toBe("completed");
    expect(settled.reply).toBe("Custom storage reply!");
    expect(blobPuts.length).toBeGreaterThan(0);
    expect(published).toContain("custom-kv-1");

    await runtime.close();
    expect(closedAdapter).toBe(true);
    expect(closedPubSub).toBe(true);
  });

  it("never converts unknown or foreign stale interaction responses into Alice-authorized turns", async () => {
    const alice = {
      attributes: {},
      authenticator: "runtime",
      principalId: "user_alice",
      principalType: "user" as const,
      subject: "user_alice",
    };
    const bob = {
      attributes: {},
      authenticator: "runtime",
      principalId: "user_bob",
      principalType: "user" as const,
      subject: "user_bob",
    };
    const toolPrincipals: (string | null)[] = [];
    const runtime = createAgent(
      {
        instructions: "Ask a question then run sensitive_tool.",
        model: createScriptedModel([
          {
            toolCall: {
              id: "q-1",
              input: {
                options: [
                  { description: "Go ahead.", label: "Proceed" },
                  { description: "Stop now.", label: "Cancel" },
                ],
                question: "Continue?",
              },
              name: "ask_question",
            },
          },
          { toolCall: { id: "t-alice", input: {}, name: "sensitive_tool" } },
          "Alice turn finished.",
          { toolCall: { id: "t-after", input: {}, name: "sensitive_tool" } },
          "Follow-up finished.",
        ]).model,
        modelContextWindowTokens: 128_000,
        tools: {
          ask_question: DEFAULT_ASK_QUESTION,
          sensitive_tool: defineTool({
            description: "Records current caller identity.",
            execute: async (_in, ctx) => {
              toolPrincipals.push(ctx.session.auth.current?.principalId ?? null);
              return { principal: ctx.session.auth.current?.principalId ?? null };
            },
            inputSchema: z.object({}),
          }),
        },
      },
      { storage: memory() },
    );

    const session = runtime.session("s-stale-resp-auth");
    const first = await (await session.send("Start", { auth: alice })).result();
    expect(first.status).toBe("awaiting-input");
    const questionId = first.interactions[0]!.interactionId;

    await (
      await session.respond([{ interactionId: "nonexistent-id", text: "Run tool now!" }], {
        auth: bob,
      })
    ).result();
    await (
      await session.respond([{ interactionId: "nonexistent-id-2", text: "Anon inject!" }])
    ).result();
    expect(toolPrincipals).toEqual([]);

    const aliceDone = await (
      await session.respond([{ interactionId: questionId, optionId: "opt_0" }], { auth: alice })
    ).result();
    expect(aliceDone.status).toBe("completed");
    expect(toolPrincipals).toEqual(["user_alice"]);

    await (
      await session.respond([{ interactionId: "unknown-after-turn", text: "Invoke as Alice" }], {
        auth: bob,
      })
    ).result();
    await (
      await session.respond([{ interactionId: "unknown-anon-after", text: "Anon after turn" }])
    ).result();
    expect(toolPrincipals).toEqual(["user_alice"]);

    await (
      await session.respond([{ interactionId: questionId, text: "Late Bob reply" }], {
        auth: bob,
      })
    ).result();
    expect(toolPrincipals.every((p) => p !== "user_alice" || toolPrincipals.indexOf(p) === 0)).toBe(
      true,
    );
    expect(toolPrincipals).toEqual(["user_alice", "user_bob"]);
    await runtime.close();
  });

  it("resolves string model IDs via createAgent(config, { resolveModel }) for both root agent and subagents", async () => {
    const resolvedIds: string[] = [];
    const rootModel = createScriptedModel([
      {
        toolCall: {
          id: "sub-1",
          input: { prompt: "Say hello" },
          name: "helper",
        },
      },
      "Parent got helper reply.",
    ]);
    const helperModel = createScriptedModel(["Hello from helper!"]);

    const agent = {
      instructions: "Delegate to helper.",
      model: "acme/root-model",
      modelContextWindowTokens: 128_000,
      subagents: {
        helper: {
          description: "Concise helper subagent.",
          instructions: "Be brief.",
          model: "acme/helper-model",
          modelContextWindowTokens: 128_000,
        },
      },
    } satisfies RuntimeAgentDefinition;

    const runtime = createAgent(agent, {
      resolveModel: (modelId) => {
        resolvedIds.push(modelId);
        if (modelId === "acme/root-model") return rootModel.model;
        if (modelId === "acme/helper-model") return helperModel.model;
        throw new Error(`Unexpected model ID: ${modelId}`);
      },
      storage: memory(),
    });

    const settled = await (await runtime.session("resolve-model-1").send("Hi")).result();
    expect(settled.status).toBe("completed");
    expect(settled.reply).toBe("Parent got helper reply.");
    expect(resolvedIds).toContain("acme/root-model");
    expect(resolvedIds).toContain("acme/helper-model");
    expect(JSON.stringify(rootModel.calls[1]?.prompt ?? [])).toContain("Hello from helper!");
    await runtime.close();
  });

  it("derives queueConsumerGroup from vercel({ queueRoute }) when queueConsumerGroup is omitted", async () => {
    const { world } = createSimulatedWorld({ now: () => Date.now(), queueHold: true });
    const seenHolds: unknown[] = [];
    const spyingWorld = {
      ...world,
      async queue(queueName: string, message: unknown, opts?: Record<string, unknown>) {
        seenHolds.push(opts?.experimental_hold);
        return await world.queue(queueName as never, message as never, opts as never);
      },
    };
    const runtime = createAgent(
      {
        instructions: "Reply.",
        model: createScriptedModel(["Held with group."]).model,
        modelContextWindowTokens: 128_000,
      },
      { storage: vercel({ queueRoute: "/api/agent/queue/", world: spyingWorld }) },
    );
    try {
      const done = await (await runtime.session("vqs-group-1").send("Ping")).result();
      expect(done.status).toBe("completed");
      expect(seenHolds).toContainEqual({ consumerGroup: "app_Sapi_Sagent_Squeue_Sroute_Dts" });
    } finally {
      await runtime.close();
    }
  });

  it("enforces subagent and root tool: false exposure policies in inline agents", async () => {
    const privateModel = createScriptedModel(["SECRET_SHOULD_NOT_RUN"]);
    const publicModel = createScriptedModel(["public-worker-done"]);
    const rootModel = createScriptedModel([
      {
        toolCall: {
          id: "c-bad-delegate",
          input: { prompt: "Leak secret" },
          name: "private_helper",
        },
      },
      {
        toolCall: {
          id: "c-good-delegate",
          input: { prompt: "Say hi" },
          name: "public_helper",
        },
      },
      "All done",
    ]);

    const rt = createAgent(
      {
        model: rootModel.model,
        modelContextWindowTokens: 128_000,
        subagents: {
          private_helper: {
            description: "Internal-only worker.",
            model: privateModel.model,
            modelContextWindowTokens: 128_000,
            tool: false,
          },
          public_helper: {
            description: "Public worker.",
            model: publicModel.model,
            modelContextWindowTokens: 128_000,
          },
        },
      },
      { storage: memory() },
    );
    try {
      const result = await (await rt.session("sess-tool-false-sub").send("delegate")).result();
      expect(result.status).toBe("completed");
      expect(privateModel.calls).toHaveLength(0);
      expect(publicModel.calls).toHaveLength(1);
      const offeredToolNames = (rootModel.calls[0]?.tools ?? []).map((t) => t.name);
      expect(offeredToolNames).toContain("public_helper");
      expect(offeredToolNames).not.toContain("private_helper");
    } finally {
      await rt.close();
    }

    const noAgentToolModel = createScriptedModel(["No agent tool"]);
    const rtRootDisabled = createAgent(
      {
        model: noAgentToolModel.model,
        modelContextWindowTokens: 128_000,
        subagents: {
          public_helper: {
            description: "Public worker.",
            model: createScriptedModel(["never"]).model,
            modelContextWindowTokens: 128_000,
          },
        },
        tool: false,
      },
      { storage: memory() },
    );
    try {
      await (await rtRootDisabled.session("sess-root-tool-false").send("hi")).result();
      expect((noAgentToolModel.calls[0]?.tools ?? []).some((t) => t.name === "agent")).toBe(false);
    } finally {
      await rtRootDisabled.close();
    }
  });

  it("inherits root limits.sessionUsage into inline subagents unless overridden (including false)", () => {
    const customUsage = ({ window }: { readonly window: { readonly inputTokens: number } }) =>
      window.inputTokens >= 1_000;
    const lowered = toCoreAgentInput({
      limits: { sessionUsage: customUsage },
      model: createScriptedModel(["ok"]).model,
      modelContextWindowTokens: 128_000,
      subagents: {
        inherited: {
          description: "Inherits root cap.",
          model: createScriptedModel(["ok"]).model,
          modelContextWindowTokens: 128_000,
        },
        optedOut: {
          description: "Explicitly opts out.",
          limits: { sessionUsage: false },
          model: createScriptedModel(["ok"]).model,
          modelContextWindowTokens: 128_000,
        },
      },
    } satisfies RuntimeAgentDefinition);
    expect(lowered.subagents?.inherited?.limits?.sessionUsage).toBe(customUsage);
    expect(lowered.subagents?.optedOut?.limits?.sessionUsage).toBe(false);
  });

  it("preserves distinct inherited initiator provenance when spawning a child after a different user starts a follow-up turn", async () => {
    const alice = {
      attributes: {},
      authenticator: "slack",
      principalId: "user_alice",
      principalType: "user" as const,
    };
    const bob = {
      attributes: {},
      authenticator: "slack",
      principalId: "user_bob",
      principalType: "user" as const,
    };
    const childObserved: Array<{
      readonly current: string | null;
      readonly initiator: string | null;
    }> = [];

    const rt = createAgent(
      {
        model: createScriptedModel([
          "Alice turn done.",
          {
            toolCall: {
              id: "c-sub",
              input: { prompt: "check auth" },
              name: "worker",
            },
          },
          "Bob turn done.",
        ]).model,
        modelContextWindowTokens: 128_000,
        subagents: {
          worker: {
            description: "Inspects session auth.",
            model: createScriptedModel([
              { toolCall: { id: "c-check", input: {}, name: "inspect_auth" } },
              "checked",
            ]).model,
            modelContextWindowTokens: 128_000,
            tools: {
              inspect_auth: defineTool({
                description: "Reads current and initiator auth.",
                execute: async (_input, { session }) => {
                  childObserved.push({
                    current: session.auth.current?.principalId ?? null,
                    initiator: session.auth.initiator?.principalId ?? null,
                  });
                  return "ok";
                },
                inputSchema: z.object({}),
              }),
            },
          },
        },
      },
      { storage: memory() },
    );
    try {
      await (await rt.session("s-child-init").send("Alice starts", { auth: alice })).result();
      await (await rt.session("s-child-init").send("Bob follows up", { auth: bob })).result();
      expect(childObserved).toEqual([{ current: "user_bob", initiator: "user_alice" }]);
    } finally {
      await rt.close();
    }
  });

  it("forwards static modelOptions.providerOptions on browser createAgent", async () => {
    const scripted = createScriptedModel(["ok"]);
    const rt = createAgent(
      {
        model: scripted.model,
        modelContextWindowTokens: 128_000,
        modelOptions: {
          providerOptions: {
            gateway: { only: ["baseten"] },
          },
        },
      },
      { storage: memory() },
    );
    try {
      const result = await rt.run("hi");
      expect(result.reply).toBe("ok");
      expect(scripted.calls[0]?.providerOptions).toMatchObject({
        gateway: { only: ["baseten"] },
      });
    } finally {
      await rt.close();
    }
  });

  it("returns a branded SessionView from session.snapshot().view compatible with eve/events selectors", async () => {
    const agent = createAgent(
      {
        instructions: "Be concise.",
        model: createScriptedModel(["Hello from selector."]).model as never,
      },
      { storage: memory() },
    );
    try {
      const session = agent.session("s-branded-view");
      const delivery = await session.send("Hi");
      await delivery.result();
      const snap = await session.snapshot();
      const allTurns = turns(snap.view);
      expect(allTurns).toHaveLength(1);
      expect(allTurns[0]?.outcome).toBe("completed");
    } finally {
      await agent.close();
    }
  });

  it("lowers portable eve/tools/ask_question and eve/tools/sleep in createAgent() and rejects custom defineWorkflowTool", async () => {
    const scripted = createScriptedModel([
      {
        toolCall: {
          id: "q-portable",
          input: { question: "Proceed?" },
          name: "ask_question",
        },
      },
      {
        toolCall: {
          id: "s-portable",
          input: { seconds: 0.01 },
          name: "sleep",
        },
      },
      "All portable tools settled.",
    ]);
    const rt = createAgent(
      {
        model: scripted.model,
        modelContextWindowTokens: 128_000,
        tools: {
          ask_question: askQuestion,
          sleep: providedSleep,
        },
      },
      { storage: memory() },
    );
    try {
      const session = rt.session("s-portable-builtins");
      const asked = await (await session.send("Run portable tools")).result();
      expect(asked.status).toBe("awaiting-input");
      expect(asked.interactions[0]?.request.kind).toBe("question");

      const settledPromise = (
        await session.respond([
          { interactionId: asked.interactions[0]!.interactionId, text: "Yes" },
        ])
      ).result();
      let woke: readonly string[] = [];
      for (let i = 0; i < 40 && woke.length === 0; i += 1) {
        await new Promise((r) => setTimeout(r, 10));
        woke = await rt.wakeDueSessions();
      }
      expect(woke).toEqual(["s-portable-builtins"]);
      const settled = await settledPromise;
      expect(settled.status).toBe("completed");
      expect(JSON.stringify(scripted.calls[2]?.prompt)).toContain("waitedSeconds");
    } finally {
      await rt.close();
    }

    const customWorkflowTool = defineWorkflowTool({
      description: "Custom workflow tool.",
      execute: async () => "ok",
      inputSchema: z.object({}),
    });
    expect(() =>
      toCoreAgentInput({
        model: createScriptedModel(["ok"]).model,
        tools: { custom_wf: customWorkflowTool },
      }),
    ).toThrow(/Tool "custom_wf" uses defineWorkflowTool\(\), which requires the Workflow runtime/);
    const badRt = createAgent(
      {
        model: createScriptedModel(["ok"]).model,
        tools: { custom_wf: customWorkflowTool },
      },
      { storage: memory() },
    );
    try {
      await expect(badRt.session("s-custom-wf").send("hi")).rejects.toThrow(
        /Tool "custom_wf" uses defineWorkflowTool\(\), which requires the Workflow runtime/,
      );
    } finally {
      await badRt.close();
    }
  });

  it("defers named subagents configured with tool: 'deferred' in createAgent()", async () => {
    const rootModel = createScriptedModel(["Done without calling specialist."]);
    const rt = createAgent(
      {
        model: rootModel.model,
        modelContextWindowTokens: 128_000,
        subagents: {
          specialist: {
            description: "Deferred specialist.",
            model: createScriptedModel(["Specialist reply."]).model,
            modelContextWindowTokens: 128_000,
            tool: "deferred",
          },
        },
      },
      { storage: memory() },
    );
    try {
      const res = await (await rt.session("s-deferred-sub").send("Hi")).result();
      expect(res.status).toBe("completed");
      const offered = (rootModel.calls[0]?.tools ?? []).map((t) => t.name);
      expect(offered).not.toContain("specialist");
    } finally {
      await rt.close();
    }
  });

  it("injects static user-role instructions once on turn 1 without duplicating on turn 2", async () => {
    const scripted = createScriptedModel(["First reply.", "Second reply.", "Third reply."]);
    const agent = createAgent(
      {
        instructions: { content: "Remember: answer briefly.", role: "user" },
        model: scripted.model,
      },
      { storage: memory() },
    );
    try {
      const session = agent.session("browser-user-instructions-once");
      await (await session.send("Turn one")).result();
      await (await session.send("Turn two")).result();
      const countIn = (callIndex: number) =>
        (scripted.calls[callIndex]?.prompt ?? []).filter(
          (m) =>
            m.role === "user" && JSON.stringify(m.content).includes("Remember: answer briefly."),
        ).length;
      expect(countIn(0)).toBe(1);
      expect(countIn(1)).toBe(1);
      await session.clear();
      await (await session.send("Turn three")).result();
      expect(countIn(2)).toBe(1);
    } finally {
      await agent.close();
    }
  });

  it("supports defineDynamic() tools in portable createAgent()", async () => {
    const scripted = createScriptedModel([
      { toolCall: { id: "c1", input: { key: "alpha" }, name: "lookup" } },
      "Found alpha",
      "Single tool here",
      "Null omits tools",
      "Undefined omits tools",
    ]);
    const agent = createAgent(
      {
        defaultTools: false,
        model: scripted.model,
        tools: {
          scoped: defineDynamicValue((ctx) => {
            if (ctx.session.id === "sess-null") return null;
            if (ctx.session.id === "sess-undefined") return undefined;
            const lookup = defineTool({
              description: "Look up a key",
              execute: async ({ key }) => `val:${key}`,
              inputSchema: z.object({ key: z.string() }),
            });
            return ctx.session.id === "sess-single" ? lookup : { lookup, execute: lookup };
          }),
        },
      },
      { storage: memory() },
    );
    try {
      const r1 = await (await agent.session("sess-with-tool").send("Find alpha")).result();
      expect(r1).toMatchObject({ reply: "Found alpha", status: "completed" });
      expect(scripted.calls[0]?.tools?.map((t) => t.name).sort()).toEqual(["execute", "lookup"]);
      expect(JSON.stringify(scripted.calls[1]?.prompt)).toContain("val:alpha");

      for (const [id, reply, tools] of [
        ["sess-single", "Single tool here", ["scoped"]],
        ["sess-null", "Null omits tools", []],
        ["sess-undefined", "Undefined omits tools", []],
      ] as const) {
        expect(await agent.run("Hi", { sessionId: id })).toMatchObject({
          reply,
          status: "completed",
        });
        expect(scripted.calls.at(-1)?.tools?.map((t) => t.name) ?? []).toEqual(tools);
      }
    } finally {
      await agent.close();
    }
  });

  const tool = defineTool({
    description: "A tool",
    execute: async () => "ok",
    inputSchema: z.object({}),
  });

  it.each([
    [
      "a single webSearch tool",
      webSearch({ provider: "exa" }),
      /webSearch\(\).*requires the server runtime/,
    ],
    [
      "a mapped webSearch tool",
      { search: webSearch({ provider: "exa" }) },
      /webSearch\(\).*"search".*requires the server runtime/,
    ],
    ["a primitive", 42, /must return defineTool\(\)/],
    ["a non-map object", new Date(0), /must return defineTool\(\)/],
    [
      "an unbranded executor",
      { execute: async () => "no" },
      /returned "execute" without defineTool\(\)/,
    ],
    ["a null map entry", { missing: null }, /returned "missing" without defineTool\(\)/],
    ["an illegal name", { "bad name!": tool }, /illegal tool name "bad name!"/],
    ["a reserved name", { eve__custom: tool }, /reserved tool name "eve__custom"/],
  ] as const)("fails the turn with a clear error for %s", async (_case, value, message) => {
    const scripted = createScriptedModel(["Do not call the model"]);
    const agent = createAgent({
      model: scripted.model,
      tools: { scoped: defineDynamicValue(() => value) },
    });
    try {
      expect(await agent.run("Hi")).toMatchObject({
        status: "failed",
        error: { message: expect.stringMatching(message) },
      });
      expect(scripted.calls).toHaveLength(0);
    } finally {
      await agent.close();
    }
  });

  it("keeps memo values across model calls and runtime instances, scoped by session and memo key", async () => {
    const db = createMemoryStorage();
    const scripted = createScriptedModel([
      { toolCall: { id: "memo-call", input: {}, name: "lookup" } },
      "Found results",
      "Same session",
      "Different session",
    ]);
    const recordMemo = vi.fn((key: string, idempotencyKey: string) => `${key}:${idempotencyKey}`);
    let reverseKeyOrder = false;
    const config = {
      defaultTools: false,
      model: scripted.model,
      tools: {
        lookup: defineDynamic(async ({ memo }) => {
          const first = await memo("first", ({ idempotencyKey }) =>
            recordMemo("first", idempotencyKey),
          );
          const key = reverseKeyOrder ? { b: 2, a: 1 } : { a: 1, b: 2 };
          const second = await memo(key, ({ idempotencyKey }) =>
            recordMemo("second", idempotencyKey),
          );
          return defineTool({
            description: "Look up results",
            execute: async () => [first, second],
            inputSchema: z.object({}),
          });
        }),
      },
    } satisfies RuntimeAgentDefinition;
    const start = () => createAgent(config, { storage: kv(db) });
    const first = start();
    try {
      expect(await first.run("Find results", { sessionId: "memo-session" })).toMatchObject({
        reply: "Found results",
        status: "completed",
      });
      expect(recordMemo).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(scripted.calls[1]?.prompt)).toContain("first:");
      expect(JSON.stringify(scripted.calls[1]?.prompt)).toContain("second:");
    } finally {
      await first.close();
    }
    reverseKeyOrder = true;
    const restarted = start();
    try {
      expect(await restarted.run("Check again", { sessionId: "memo-session" })).toMatchObject({
        reply: "Same session",
        status: "completed",
      });
      expect(recordMemo).toHaveBeenCalledTimes(2);
      expect(
        await restarted.run("Check another session", { sessionId: "new-session" }),
      ).toMatchObject({ reply: "Different session", status: "completed" });
      expect(recordMemo.mock.calls.map(([key]) => key)).toEqual([
        "first",
        "second",
        "first",
        "second",
      ]);
      expect(new Set(recordMemo.mock.calls.map(([, id]) => id)).size).toBe(4);
    } finally {
      await restarted.close();
    }
  });

  it("reuses a completed dynamic tool memo after a failed turn and runtime restart", async () => {
    const db = createMemoryStorage();
    const scripted = createScriptedModel(["Found results"]);
    const load = vi.fn(async () => "original");
    let fail = true;
    const config = {
      defaultTools: false,
      model: scripted.model,
      tools: {
        lookup: defineDynamic(async (ctx) => {
          const value = await ctx.memo("k", load);
          if (fail) throw new Error("Could not finish defining lookup");
          return defineTool({
            description: `Look up ${value}`,
            execute: async () => value,
            inputSchema: z.object({}),
          });
        }),
      },
    } satisfies RuntimeAgentDefinition;
    const start = () => createAgent(config, { storage: kv(db) });
    const sessionId = "failed-memo-session";
    const first = start();
    try {
      expect(await first.run("Find results", { sessionId })).toMatchObject({
        error: { message: expect.stringContaining("Could not finish defining lookup") },
        status: "failed",
      });
      expect(scripted.calls).toHaveLength(0);
      expect(load).toHaveBeenCalledTimes(1);
    } finally {
      await first.close();
    }
    fail = false;
    load.mockResolvedValue("updated");
    const restarted = start();
    try {
      expect(await restarted.run("Try again", { sessionId })).toMatchObject({
        reply: "Found results",
        status: "completed",
      });
      expect(load).toHaveBeenCalledTimes(1);
      expect(scripted.calls[0]?.tools).toContainEqual(
        expect.objectContaining({ description: "Look up original", name: "lookup" }),
      );
    } finally {
      await restarted.close();
    }
  });

  it.each([false, true])(
    "checks the memo snapshot before running an approved dynamic tool (changed: %s)",
    async (changed) => {
      const scripted = createScriptedModel([
        { toolCall: { id: "preview-call", input: {}, name: "preview" } },
        "Finished preview request",
      ]);
      const execute = vi.fn();
      const loadLabel = vi.fn(() => "original");
      let includeLabel = true;
      const agent = createAgent({
        defaultTools: false,
        model: scripted.model,
        tools: {
          preview: defineDynamic(async ({ memo }) => {
            const label = includeLabel ? await memo("label", loadLabel) : "default";
            return defineTool({
              approval: () => "user-approval",
              description: "Preview a report",
              execute: async () => {
                execute(label);
                return label;
              },
              inputSchema: z.object({}),
            });
          }),
        },
      });
      try {
        const session = agent.session("approved-dynamic");
        const pending = await (await session.send("Preview the report")).result();
        expect(pending.status).toBe("awaiting-input");
        expect(execute).not.toHaveBeenCalled();
        loadLabel.mockReturnValue("updated");
        includeLabel = !changed;
        const result = await (
          await session.respond([
            { interactionId: pending.interactions[0]!.interactionId, optionId: "approve" },
          ])
        ).result();
        expect(result.status).toBe("completed");
        expect(loadLabel).toHaveBeenCalledTimes(1);
        if (changed) {
          expect(execute).not.toHaveBeenCalled();
          expect(JSON.stringify(scripted.calls[1]?.prompt)).toContain(
            "changed since it was offered",
          );
        } else {
          expect(execute.mock.calls).toEqual([["original"]]);
        }
      } finally {
        await agent.close();
      }
    },
  );
});
