import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "#compiled/zod/index.js";

import { contextStorage } from "#context/container.js";
import { CapabilitiesKey, type SessionAuthContext } from "#context/keys.js";
import { createAgent } from "#embed/create-agent.js";
import { isSessionEnded } from "#hosts/fenced/actor-shared.js";
import { createMemoryStorage, type SessionStorage } from "#hosts/fenced/storage.js";
import { attachClientContext } from "#shared/client-context.js";
import {
  createInitialSessionRecord,
  SESSION_KEY_PREFIX,
  sessionStorageKey,
  syncAlarmIndex,
  type SessionRecord,
} from "#hosts/fenced/session-record.js";
import { createLocalRuntime, type LocalRuntime } from "#hosts/local/runtime.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { sleep } from "#public/tools/sleep.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { defineTool } from "#tools/definition.js";

const runtimes: LocalRuntime[] = [];

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const rt of runtimes.splice(0)) {
    await rt.dispose();
  }
});

const readStoredRecord = async (
  storage: SessionStorage,
  sessionId: string,
): Promise<SessionRecord | undefined> => {
  const entry = await storage.get(sessionStorageKey(sessionId));
  return entry === undefined ? undefined : (JSON.parse(entry.value) as SessionRecord);
};

const deliveryFor = (deliveryId: string) => ({
  channelKind: "http",
  channelName: "http",
  deliveryId,
});

const consumedDeliveries = async (
  runtime: LocalRuntime,
  sessionId: string,
): Promise<
  { readonly deliveryId: string; readonly text: string; readonly turnId: string | undefined }[]
> => {
  const consumed: { deliveryId: string; text: string; turnId: string | undefined }[] = [];
  for await (const event of await runtime.getEventStream(sessionId, { follow: false })) {
    if (event.type !== "delivery.consumed") continue;
    consumed.push({
      deliveryId: event.data.deliveryId,
      text: event.data.parts.map((part) => (part.kind === "text" ? part.text : "")).join(""),
      turnId: event.data.turnId,
    });
  }
  return consumed;
};

const testAdapter = {
  kind: "http",
};

const alice: SessionAuthContext = {
  attributes: {},
  authenticator: "test",
  principalId: "alice",
  principalType: "user",
};

const bob: SessionAuthContext = {
  attributes: {},
  authenticator: "test",
  principalId: "bob",
  principalType: "user",
};

describe("createLocalRuntime security and durability regressions", () => {
  it("preserves RunInput.capabilities.requestInput: false in session context", async () => {
    let seenCapabilities: { readonly requestInput?: boolean } | undefined;
    const agent = await createAgent({
      instructions: "Test",
      model: markMockModel(
        createScriptedModel([
          { toolCall: { id: "ask-1", input: {}, name: "inspectCaps" } },
          "Done.",
        ]).model,
      ),
      modelContextWindowTokens: 128_000,
      name: "caps-agent",
      tools: {
        inspectCaps: defineTool({
          description: "Inspects session capabilities.",
          execute: async () => {
            seenCapabilities = contextStorage.getStore()?.get(CapabilitiesKey);
            return "checked";
          },
          inputSchema: z.object({}),
        }),
      },
    });
    const rt = createLocalRuntime({ agent });
    runtimes.push(rt);
    const handle = await rt.createSession({
      adapter: testAdapter,
      auth: alice,
      capabilities: { requestInput: false },
      input: { message: "go" },
    });
    await rt.idle();
    expect(handle.sessionId).toBeTruthy();
    expect(seenCapabilities).toEqual({ requestInput: false });
  });

  it("serializes concurrent createSession calls for the same continuationToken into one session", async () => {
    const base = createMemoryStorage();
    let contCasCalls = 0;
    const delayedStorage: SessionStorage = {
      ...base,
      async cas(key, expectedVersion, value) {
        if (key.startsWith("cont:")) {
          contCasCalls += 1;
          await new Promise((resolve) => setTimeout(resolve, contCasCalls === 1 ? 15 : 5));
        }
        return await base.cas(key, expectedVersion, value);
      },
    };
    const agent = await createAgent({
      instructions: "Test",
      model: markMockModel(createScriptedModel(["First.", "Second."]).model),
      modelContextWindowTokens: 128_000,
      name: "cont-race-agent",
    });
    const rt = createLocalRuntime({ agent }, { storage: delayedStorage });
    runtimes.push(rt);

    const [a, b] = await Promise.all([
      rt.createSession({
        adapter: testAdapter,
        auth: alice,
        continuationToken: "shared-thread-1",
        input: { message: "hello A" },
      }),
      rt.createSession({
        adapter: testAdapter,
        auth: alice,
        continuationToken: "shared-thread-1",
        input: { message: "hello B" },
      }),
    ]);
    await rt.idle();
    expect(a.sessionId).toBe(b.sessionId);
    expect([a.claimedContinuation === false, b.claimedContinuation === false].sort()).toEqual([
      false,
      true,
    ]);
  });

  it("bounds dispose() with disposeGraceMs when a turn is mid-stream", async () => {
    const entered = Promise.withResolvers<void>();
    let aborted = false;
    const agent = await createAgent({
      instructions: "Test",
      model: markMockModel(
        createScriptedModel(async ({ abortSignal }) => {
          entered.resolve();
          await new Promise<void>((resolve) => {
            if (abortSignal?.aborted) {
              aborted = true;
              resolve();
              return;
            }
            abortSignal?.addEventListener(
              "abort",
              () => {
                aborted = true;
                resolve();
              },
              { once: true },
            );
          });
          return "aborted";
        }).model,
      ),
      modelContextWindowTokens: 128_000,
      name: "dispose-grace-agent",
    });
    const rt = createLocalRuntime({ agent }, { disposeGraceMs: 40 });
    runtimes.push(rt);
    await rt.createSession({
      adapter: testAdapter,
      auth: alice,
      input: { message: "hang" },
    });
    await entered.promise;
    await rt.dispose();
    runtimes.pop();
    expect(aborted).toBe(true);
  });

  it("reclaims a dead-PID local lease immediately and wakes queued deliveries after an active foreign lease expires", async () => {
    const storage = createMemoryStorage();
    let clock = 10_000;
    const agent = await createAgent({
      instructions: "Test",
      model: markMockModel(
        createScriptedModel(["Reclaimed dead PID.", "Woken after foreign lease."]).model,
      ),
      modelContextWindowTokens: 128_000,
      name: "lease-recovery-agent",
    });

    const deadRecord: SessionRecord = {
      ...createInitialSessionRecord("sess-dead-pid", clock),
      fence: 2,
      leaseExpiresAt: clock + 30_000,
      ownerId: "local:99999999:dead-uuid",
      updatedAt: clock,
    };
    await storage.cas(sessionStorageKey("sess-dead-pid"), null, JSON.stringify(deadRecord));

    const foreignRecord: SessionRecord = {
      ...createInitialSessionRecord("sess-foreign-live", clock),
      fence: 2,
      leaseExpiresAt: clock + 50,
      ownerId: "external-owner:live",
      updatedAt: clock,
    };
    await storage.cas(sessionStorageKey("sess-foreign-live"), null, JSON.stringify(foreignRecord));

    const rt = createLocalRuntime({ agent }, { now: () => clock, storage });
    runtimes.push(rt);

    await rt.dispatchSession({
      command: { auth: alice, kind: "send", payload: { message: "resume dead" } },
      sessionId: "sess-dead-pid",
    });
    await rt.idle();
    const deadAfter = JSON.parse(
      (await storage.get(sessionStorageKey("sess-dead-pid")))!.value,
    ) as SessionRecord;
    expect(deadAfter.pendingInputs).toHaveLength(0);
    expect(deadAfter.fence).toBeGreaterThan(2);

    await rt.dispatchSession({
      command: { auth: alice, kind: "send", payload: { message: "resume foreign" } },
      sessionId: "sess-foreign-live",
    });
    clock += 100;
    await expect
      .poll(async () => {
        const current = JSON.parse(
          (await storage.get(sessionStorageKey("sess-foreign-live")))!.value,
        ) as SessionRecord;
        return current.pendingInputs.length;
      })
      .toBe(0);
    await rt.idle();
  });

  it("ignores stale or null turnId cancel without cancelling active work", async () => {
    const entered = Promise.withResolvers<AbortSignal | undefined>();
    const release = Promise.withResolvers<void>();
    const agent = await createAgent({
      instructions: "Test",
      model: markMockModel(
        createScriptedModel(async ({ abortSignal }) => {
          entered.resolve(abortSignal);
          await release.promise;
          return "Completed active turn.";
        }).model,
      ),
      modelContextWindowTokens: 128_000,
      name: "stale-cancel-agent",
    });
    const rt = createLocalRuntime({ agent });
    runtimes.push(rt);
    const handle = await rt.createSession({
      adapter: testAdapter,
      auth: alice,
      input: { message: "start" },
    });
    const signal = await entered.promise;

    const cancelNull = rt.dispatchSession({
      command: {
        deliveryId: "cancel-null",
        kind: "cancel",
        turnId: null,
      },
      sessionId: handle.sessionId,
    });
    const cancelStale = rt.dispatchSession({
      command: {
        deliveryId: "cancel-stale",
        kind: "cancel",
        turnId: "stale-turn-id",
      },
      sessionId: handle.sessionId,
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(signal?.aborted).toBe(false);

    release.resolve();
    await Promise.all([cancelNull, cancelStale]);
    await rt.idle();
  });

  it("does not cancel another participant's waiting turn when a different principal sends with default match policy", async () => {
    const storage = createMemoryStorage();
    const entered = Promise.withResolvers<AbortSignal | undefined>();
    const release = Promise.withResolvers<void>();
    let calls = 0;
    const agent = await createAgent({
      instructions: "Test",
      model: markMockModel(
        createScriptedModel(async ({ abortSignal }) => {
          calls += 1;
          if (calls === 1) {
            entered.resolve(abortSignal);
            await release.promise;
            return "Alice turn complete.";
          }
          return "Bob turn complete.";
        }).model,
      ),
      modelContextWindowTokens: 128_000,
      name: "shared-channel-agent",
    });
    const rt = createLocalRuntime({ agent }, { storage });
    runtimes.push(rt);

    const handle = await rt.createSession({
      adapter: testAdapter,
      auth: alice,
      input: { message: "Alice starts" },
    });
    const aliceSignal = await entered.promise;

    await rt.dispatchSession({
      command: {
        auth: bob,
        kind: "send",
        payload: { message: "Bob interrupts" },
      },
      sessionId: handle.sessionId,
    });
    expect(aliceSignal?.aborted).toBe(false);

    release.resolve();
    await rt.idle();
    expect(calls).toBe(2);
  });

  it("coalesces two queued sends into one take that carries both delivery IDs once", async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const prompts: string[] = [];
    const agent = await createAgent({
      instructions: "Test",
      model: markMockModel(
        createScriptedModel(async (options) => {
          prompts.push(JSON.stringify(options.prompt));
          if (prompts.length === 1) {
            entered.resolve();
            await release.promise;
            return "First turn complete.";
          }
          return "Second turn complete.";
        }).model,
      ),
      modelContextWindowTokens: 128_000,
      name: "queue-coalesce-agent",
    });
    const storage = createMemoryStorage();
    const rt = createLocalRuntime({ agent }, { storage });
    runtimes.push(rt);

    const handle = await rt.createSession({
      adapter: testAdapter,
      auth: alice,
      input: { message: "Start" },
    });
    await entered.promise;

    await rt.dispatchSession({
      command: {
        auth: alice,
        delivery: deliveryFor("queued-one"),
        kind: "send",
        payload: { message: "follow-up one" },
        turnPolicy: "queue",
      },
      sessionId: handle.sessionId,
    });
    await rt.dispatchSession({
      command: {
        auth: alice,
        delivery: deliveryFor("queued-two"),
        kind: "send",
        payload: { message: "follow-up two" },
        turnPolicy: "queue",
      },
      sessionId: handle.sessionId,
    });

    await expect
      .poll(async () =>
        (await readStoredRecord(storage, handle.sessionId))?.pendingInputs.map(
          (entry) => entry.deliveryId,
        ),
      )
      .toEqual(["queued-one", "queued-two"]);

    release.resolve();
    await rt.idle();

    expect(prompts).toHaveLength(2);
    const consumed = await consumedDeliveries(rt, handle.sessionId);
    expect(consumed.filter((entry) => entry.deliveryId === "queued-one")).toEqual([
      expect.objectContaining({ deliveryId: "queued-one", text: "follow-up one" }),
    ]);
    expect(consumed.filter((entry) => entry.deliveryId === "queued-two")).toEqual([
      expect.objectContaining({ deliveryId: "queued-two", text: "follow-up two" }),
    ]);
    const settled = await readStoredRecord(storage, handle.sessionId);
    expect(settled?.pendingInputs).toEqual([]);
    expect(settled?.deliveredIds?.filter((id) => id === "queued-one")).toEqual(["queued-one"]);
    expect(settled?.deliveredIds?.filter((id) => id === "queued-two")).toEqual(["queued-two"]);
  });

  it("does not coalesce queued sends from different or anonymous principals", async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const prompts: string[] = [];
    const agent = await createAgent({
      instructions: "Test",
      model: markMockModel(
        createScriptedModel(async (options) => {
          prompts.push(JSON.stringify(options.prompt));
          if (prompts.length === 1) {
            entered.resolve();
            await release.promise;
            return "First turn complete.";
          }
          return "Follow-up turn complete.";
        }).model,
      ),
      modelContextWindowTokens: 128_000,
      name: "queue-principal-agent",
    });
    const storage = createMemoryStorage();
    const rt = createLocalRuntime({ agent }, { storage });
    runtimes.push(rt);

    const handle = await rt.createSession({
      adapter: testAdapter,
      auth: alice,
      input: { message: "Start" },
    });
    await entered.promise;

    const queuedSends: readonly {
      readonly auth?: SessionAuthContext;
      readonly deliveryId: string;
      readonly message: string;
    }[] = [
      { auth: alice, deliveryId: "alice-queued", message: "alice follow-up" },
      { auth: bob, deliveryId: "bob-queued", message: "bob follow-up" },
      { deliveryId: "anon-queued", message: "anon follow-up" },
    ];
    for (const command of queuedSends) {
      await rt.dispatchSession({
        command: {
          ...(command.auth !== undefined && { auth: command.auth }),
          delivery: deliveryFor(command.deliveryId),
          kind: "send",
          payload: { message: command.message },
          turnPolicy: "queue",
        },
        sessionId: handle.sessionId,
      });
    }

    await expect
      .poll(async () =>
        (await readStoredRecord(storage, handle.sessionId))?.pendingInputs.map(
          (entry) => entry.deliveryId,
        ),
      )
      .toEqual(["alice-queued", "bob-queued", "anon-queued"]);

    release.resolve();
    await rt.idle();

    expect(prompts).toHaveLength(4);
    const consumed = await consumedDeliveries(rt, handle.sessionId);
    expect(consumed.filter((entry) => entry.deliveryId === "alice-queued")).toEqual([
      expect.objectContaining({ deliveryId: "alice-queued", text: "alice follow-up" }),
    ]);
    expect(consumed.filter((entry) => entry.deliveryId === "bob-queued")).toEqual([
      expect.objectContaining({ deliveryId: "bob-queued", text: "bob follow-up" }),
    ]);
    expect(consumed.filter((entry) => entry.deliveryId === "anon-queued")).toEqual([
      expect.objectContaining({ deliveryId: "anon-queued", text: "anon follow-up" }),
    ]);
  });

  it("replays a durable queued send once when a fresh runtime cold-wakes", async () => {
    const entered = Promise.withResolvers<void>();
    let epoch: "old" | "new" = "old";
    const calls: { epoch: "old" | "new"; prompt: string }[] = [];
    const agent = await createAgent({
      instructions: "Test",
      model: markMockModel(
        createScriptedModel(async (options) => {
          calls.push({ epoch, prompt: JSON.stringify(options.prompt) });
          if (epoch === "old") {
            entered.resolve();
            await new Promise<void>((resolve) => {
              if (options.abortSignal?.aborted === true) {
                resolve();
                return;
              }
              options.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
            });
          }
          return epoch === "old" ? "First turn complete." : "Replayed turn complete.";
        }).model,
      ),
      modelContextWindowTokens: 128_000,
      name: "queue-cold-wake-agent",
    });
    const storage = createMemoryStorage();
    const rt = createLocalRuntime({ agent }, { disposeGraceMs: 10, storage });
    runtimes.push(rt);

    const handle = await rt.createSession({
      adapter: testAdapter,
      auth: alice,
      input: { message: "Start" },
    });
    await entered.promise;

    await rt.dispatchSession({
      command: {
        auth: alice,
        delivery: deliveryFor("queued-before-restart"),
        kind: "send",
        payload: { message: "queued before restart" },
        turnPolicy: "queue",
      },
      sessionId: handle.sessionId,
    });
    await rt.dispose();
    runtimes.pop();
    await rt.settled(handle.sessionId);
    expect(calls.map((call) => call.epoch)).toEqual(["old"]);

    const afterDispose = await readStoredRecord(storage, handle.sessionId);
    expect(
      afterDispose?.pendingInputs.some(
        (entry) =>
          entry.deliveryId === "queued-before-restart" ||
          (entry.deliveries ?? []).some(
            (delivery) => delivery.deliveryId === "queued-before-restart",
          ),
      ),
    ).toBe(true);

    epoch = "new";
    const reloaded = createLocalRuntime({ agent }, { storage });
    runtimes.push(reloaded);
    await reloaded.idle();

    const consumed = await consumedDeliveries(reloaded, handle.sessionId);
    const ids = consumed.map((entry) => entry.deliveryId);
    expect(new Set(ids).size).toBe(ids.length);
    const queuedConsumed = consumed.filter((entry) => entry.deliveryId === "queued-before-restart");
    expect(queuedConsumed).toHaveLength(1);
    expect(queuedConsumed[0]?.turnId).toEqual(expect.any(String));
    expect(calls.map((call) => call.epoch)).toEqual(["old", "new"]);
    expect(calls[1]?.prompt).toContain("queued before restart");
    expect(await readStoredRecord(storage, handle.sessionId)).toMatchObject({
      pendingInputs: [],
    });
  });

  it("does not duplicate a durable queued send when an explicit dispatch races cold wake", async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let calls = 0;
    const agent = await createAgent({
      instructions: "Test",
      model: markMockModel(
        createScriptedModel(async () => {
          calls += 1;
          if (calls === 1) {
            entered.resolve();
            await release.promise;
            return "First turn complete.";
          }
          return "Queued turn complete.";
        }).model,
      ),
      modelContextWindowTokens: 128_000,
      name: "queue-restart-agent",
    });
    const storage = createMemoryStorage();
    const rt = createLocalRuntime({ agent }, { disposeGraceMs: 10, storage });
    runtimes.push(rt);

    const handle = await rt.createSession({
      adapter: testAdapter,
      auth: alice,
      input: { message: "Start" },
    });
    await entered.promise;

    await rt.dispatchSession({
      command: {
        auth: alice,
        delivery: deliveryFor("queued-before-restart"),
        kind: "send",
        payload: { message: "queued before restart" },
        turnPolicy: "queue",
      },
      sessionId: handle.sessionId,
    });
    await rt.dispose();
    runtimes.pop();
    release.resolve();

    const reloaded = createLocalRuntime({ agent }, { storage });
    runtimes.push(reloaded);
    await reloaded.dispatchSession({
      command: {
        auth: alice,
        delivery: deliveryFor("after-restart"),
        kind: "send",
        payload: { message: "after restart" },
      },
      sessionId: handle.sessionId,
    });
    await reloaded.idle();

    const consumed = await consumedDeliveries(reloaded, handle.sessionId);
    expect(consumed.filter((entry) => entry.deliveryId === "queued-before-restart")).toHaveLength(
      1,
    );
    expect(consumed.filter((entry) => entry.deliveryId === "after-restart")).toHaveLength(1);
  });

  it("preserves turn-local client context through the local actor and a runtime reload", async () => {
    const prompts: string[] = [];
    const agent = await createAgent({
      instructions: "Test",
      model: markMockModel(
        createScriptedModel(async (options) => {
          prompts.push(JSON.stringify(options.prompt));
          return "ok";
        }).model,
      ),
      modelContextWindowTokens: 128_000,
      name: "client-context-agent",
    });
    const storage = createMemoryStorage();
    const rt = createLocalRuntime({ agent }, { storage });
    runtimes.push(rt);

    const handle = await rt.createSession({
      adapter: testAdapter,
      auth: alice,
      input: { message: "Start" },
    });
    await rt.idle();

    await rt.dispatchSession({
      command: {
        auth: alice,
        delivery: deliveryFor("ctx-one"),
        kind: "send",
        payload: attachClientContext({ message: "second" }, ["clientctx-first"]),
      },
      sessionId: handle.sessionId,
    });
    await rt.idle();
    expect(prompts.at(-1)).toContain("clientctx-first");

    await rt.dispatchSession({
      command: {
        auth: alice,
        delivery: deliveryFor("ctx-two"),
        kind: "send",
        payload: attachClientContext({ message: "third" }, ["clientctx-second"]),
      },
      sessionId: handle.sessionId,
    });
    await rt.idle();
    expect(prompts.at(-1)).toContain("clientctx-second");
    expect(prompts.at(-1)).not.toContain("clientctx-first");

    await rt.dispose();
    const reloaded = createLocalRuntime({ agent }, { storage });
    runtimes.push(reloaded);
    await reloaded.dispatchSession({
      command: {
        auth: alice,
        delivery: deliveryFor("ctx-three"),
        kind: "send",
        payload: attachClientContext({ message: "fourth" }, ["clientctx-after-reload"]),
      },
      sessionId: handle.sessionId,
    });
    await reloaded.idle();
    expect(prompts.at(-1)).toContain("clientctx-after-reload");
  });

  it("does not expire a session while a turn is open and restarts the idle window at turn end", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const storage = createMemoryStorage();
    const entered = Promise.withResolvers<AbortSignal | undefined>();
    const release = Promise.withResolvers<void>();
    const agent = await createAgent({
      instructions: "Test",
      limits: { sessionTimeoutMs: 1_500 },
      model: markMockModel(
        createScriptedModel(
          async ({ abortSignal }) => {
            entered.resolve(abortSignal);
            await release.promise;
            return "Turn finished.";
          },
          { chunkDelayInMs: null },
        ).model,
      ),
      modelContextWindowTokens: 128_000,
      name: "timeout-open-turn-agent",
    });
    const rt = createLocalRuntime({ agent }, { storage });
    runtimes.push(rt);

    try {
      const handle = await rt.createSession({
        adapter: testAdapter,
        auth: alice,
        input: { message: "slow turn" },
      });
      const signal = await entered.promise;

      await vi.advanceTimersByTimeAsync(10_000);
      expect(signal?.aborted).toBe(false);
      expect(isSessionEnded(await readStoredRecord(storage, handle.sessionId))).toBe(false);

      release.resolve();
      await rt.idle();
      expect(isSessionEnded(await readStoredRecord(storage, handle.sessionId))).toBe(false);

      await vi.advanceTimersByTimeAsync(1_500);
      await rt.idle();
      expect(isSessionEnded(await readStoredRecord(storage, handle.sessionId))).toBe(true);
    } finally {
      release.resolve();
    }
  });

  const expectNoIdleDeadline = async (
    limits: { readonly sessionTimeoutMs: false } | undefined,
  ): Promise<void> => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const storage = createMemoryStorage();
    const agent = await createAgent({
      instructions: "Test",
      ...(limits !== undefined && { limits }),
      model: markMockModel(createScriptedModel(["Idle."], { chunkDelayInMs: null }).model),
      modelContextWindowTokens: 128_000,
      name: "timeout-disabled-agent",
    });
    const rt = createLocalRuntime({ agent }, { storage });
    runtimes.push(rt);

    const handle = await rt.createSession({
      adapter: testAdapter,
      auth: alice,
      input: { message: "quick turn" },
    });
    await rt.idle();
    await vi.advanceTimersByTimeAsync(100_000);
    expect(isSessionEnded(await readStoredRecord(storage, handle.sessionId))).toBe(false);
  };

  it("never arms an idle deadline when limits.sessionTimeoutMs is false", async () => {
    await expectNoIdleDeadline({ sessionTimeoutMs: false });
  });

  it("never arms an idle deadline when limits.sessionTimeoutMs is omitted", async () => {
    await expectNoIdleDeadline(undefined);
  });

  it("re-arms the persisted idle deadline when a fresh runtime adopts a session", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const storage = createMemoryStorage();
    const agent = await createAgent({
      instructions: "Test",
      limits: { sessionTimeoutMs: 1_500 },
      model: markMockModel(createScriptedModel(["Turn finished."], { chunkDelayInMs: null }).model),
      modelContextWindowTokens: 128_000,
      name: "timeout-restart-agent",
    });
    const rt = createLocalRuntime({ agent }, { storage });
    runtimes.push(rt);

    const handle = await rt.createSession({
      adapter: testAdapter,
      auth: alice,
      input: { message: "first turn" },
    });
    await rt.idle();
    expect(isSessionEnded(await readStoredRecord(storage, handle.sessionId))).toBe(false);

    await rt.dispose();
    runtimes.pop();

    const reloaded = createLocalRuntime({ agent }, { storage });
    runtimes.push(reloaded);
    await reloaded.dispatchSession({
      command: { auth: alice, kind: "send", payload: { message: "after restart" } },
      sessionId: handle.sessionId,
    });
    await reloaded.idle();
    expect(isSessionEnded(await readStoredRecord(storage, handle.sessionId))).toBe(false);

    await vi.advanceTimersByTimeAsync(1_500);
    await reloaded.idle();
    expect(isSessionEnded(await readStoredRecord(storage, handle.sessionId))).toBe(true);
  });

  it("restores the persisted idle deadline during startup recovery without a command", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const storage = createMemoryStorage();
    const agent = await createAgent({
      instructions: "Test",
      limits: { sessionTimeoutMs: 1_500 },
      model: markMockModel(createScriptedModel(["Turn finished."], { chunkDelayInMs: null }).model),
      modelContextWindowTokens: 128_000,
      name: "timeout-startup-agent",
    });
    const rt = createLocalRuntime({ agent }, { storage });
    runtimes.push(rt);

    const handle = await rt.createSession({
      adapter: testAdapter,
      auth: alice,
      input: { message: "first turn" },
    });
    await rt.idle();
    expect(isSessionEnded(await readStoredRecord(storage, handle.sessionId))).toBe(false);

    await rt.dispose();
    runtimes.pop();

    const reloaded = createLocalRuntime({ agent }, { storage });
    runtimes.push(reloaded);
    await reloaded.idle();
    expect(isSessionEnded(await readStoredRecord(storage, handle.sessionId))).toBe(false);

    await vi.advanceTimersByTimeAsync(1_500);
    await reloaded.idle();
    expect(isSessionEnded(await readStoredRecord(storage, handle.sessionId))).toBe(true);
  });

  it("does not extend the idle deadline on repeated adoption", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const storage = createMemoryStorage();
    const agent = await createAgent({
      instructions: "Test",
      limits: { sessionTimeoutMs: 1_500 },
      model: markMockModel(createScriptedModel(["Turn finished."], { chunkDelayInMs: null }).model),
      modelContextWindowTokens: 128_000,
      name: "timeout-adopt-agent",
    });
    const rt = createLocalRuntime({ agent }, { storage });
    runtimes.push(rt);

    const handle = await rt.createSession({
      adapter: testAdapter,
      auth: alice,
      input: { message: "first turn" },
    });
    await rt.idle();

    await vi.advanceTimersByTimeAsync(1_000);
    await rt.dispatchSession({
      command: { data: { kind: "probe", value: {} }, kind: "emit-data" },
      sessionId: handle.sessionId,
    });
    await vi.advanceTimersByTimeAsync(500);
    await rt.idle();
    expect(isSessionEnded(await readStoredRecord(storage, handle.sessionId))).toBe(true);
  });

  it("restores persisted child agent identity on startup recovery and fails closed when unavailable", async () => {
    const storage = createMemoryStorage();
    const worker1 = createScriptedModel(["worker-initial"], { chunkDelayInMs: null });
    const root1 = createScriptedModel(
      [
        { toolCall: { id: "call-worker", input: { message: "delegate" }, name: "worker" } },
        "delegated",
      ],
      { chunkDelayInMs: null },
    );
    const agent1 = await createAgent({
      instructions: "ROOT_INSTRUCTIONS",
      model: markMockModel(root1.model),
      modelContextWindowTokens: 128_000,
      name: "root-agent",
      subagents: {
        worker: {
          description: "Worker subagent.",
          instructions: "WORKER_INSTRUCTIONS",
          model: markMockModel(worker1.model),
          modelContextWindowTokens: 128_000,
        },
      },
    });
    const rt1 = createLocalRuntime({ agent: agent1 }, { storage });
    runtimes.push(rt1);

    const handle = await rt1.createSession({
      adapter: testAdapter,
      auth: alice,
      input: { message: "start" },
    });
    await rt1.idle();
    await rt1.dispose();
    runtimes.pop();

    const sessionKeys = await storage.list(SESSION_KEY_PREFIX);
    const childKey = sessionKeys.find((key) => key !== sessionStorageKey(handle.sessionId));
    expect(childKey).toBeDefined();
    const childSessionId = childKey!.slice(SESSION_KEY_PREFIX.length);

    const enqueueChildRecovery = async (deliveryId: string, message: string) => {
      const entry = (await storage.get(childKey!))!;
      const record = JSON.parse(entry.value) as SessionRecord;
      const next: SessionRecord = {
        ...record,
        pendingInputs: [...record.pendingInputs, { deliveryId, message }],
      };
      const wrote = await storage.cas(childKey!, entry.version, JSON.stringify(next));
      expect(wrote.ok).toBe(true);
      await syncAlarmIndex(storage, childSessionId, next.fence, 0);
    };

    await enqueueChildRecovery("child-recover-1", "recover on worker");

    const root2 = createScriptedModel(["wrong-root-reply"], { chunkDelayInMs: null });
    const worker2 = createScriptedModel(["worker-recovered"], { chunkDelayInMs: null });
    const agent2 = await createAgent({
      instructions: "ROOT_INSTRUCTIONS",
      model: markMockModel(root2.model),
      modelContextWindowTokens: 128_000,
      name: "root-agent",
      subagents: {
        worker: {
          description: "Worker subagent.",
          instructions: "WORKER_INSTRUCTIONS",
          model: markMockModel(worker2.model),
          modelContextWindowTokens: 128_000,
        },
      },
    });
    const rt2 = createLocalRuntime({ agent: agent2 }, { storage });
    runtimes.push(rt2);
    await expect.poll(() => worker2.calls.length).toBe(1);
    await rt2.idle();
    expect(root2.calls).toHaveLength(0);
    const workerPrompt = JSON.stringify(worker2.calls[0]!.prompt);
    expect(workerPrompt).toContain("WORKER_INSTRUCTIONS");
    expect(workerPrompt).not.toContain("ROOT_INSTRUCTIONS");
    expect((await readStoredRecord(storage, childSessionId))?.pendingInputs).toHaveLength(0);
    await rt2.dispose();
    runtimes.pop();

    await enqueueChildRecovery("child-recover-2", "missing worker");

    const root3 = createScriptedModel(["must-not-run"], { chunkDelayInMs: null });
    const agent3 = await createAgent({
      instructions: "ROOT_INSTRUCTIONS",
      model: markMockModel(root3.model),
      modelContextWindowTokens: 128_000,
      name: "root-agent",
    });
    const rt3 = createLocalRuntime({ agent: agent3 }, { storage });
    runtimes.push(rt3);
    await rt3.idle();
    expect(root3.calls).toHaveLength(0);
    expect((await readStoredRecord(storage, childSessionId))?.pendingInputs).toHaveLength(1);
  });

  it("steers a durable workflow sleep tool early even when sent immediately on call.requested", async () => {
    const prompts: string[] = [];
    const agent = await createAgent({
      instructions: "Test",
      model: markMockModel(
        createScriptedModel(
          [
            { toolCall: { input: { seconds: 120 }, name: "sleep" } },
            (options) => {
              prompts.push(JSON.stringify(options.prompt));
              return "Steered after sleep.";
            },
          ],
          { chunkDelayInMs: null },
        ).model,
      ),
      modelContextWindowTokens: 128_000,
      name: "workflow-sleep-steer-agent",
      tools: { sleep },
    });
    const storage = createMemoryStorage();
    const rt = createLocalRuntime({ agent }, { storage });
    runtimes.push(rt);

    const handle = await rt.createSession({
      adapter: testAdapter,
      auth: alice,
      input: { message: "go to sleep" },
    });

    for await (const event of await rt.getEventStream(handle.sessionId, { follow: true })) {
      if (event.type === "call.requested" && event.data.capability.name === "sleep") {
        await rt.dispatchSession({
          command: {
            auth: alice,
            delivery: deliveryFor("steer-sleep"),
            kind: "send",
            payload: { message: "wake up now" },
            turnPolicy: "steer",
          },
          sessionId: handle.sessionId,
        });
        break;
      }
    }
    await rt.idle();

    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("wake up now");

    const outcomes: string[] = [];
    for await (const event of await rt.getEventStream(handle.sessionId, { follow: false })) {
      if (event.type === "turn.settled") outcomes.push(event.data.outcome);
    }
    expect(outcomes).toEqual(["completed"]);
  });

  it("does not interrupt a durable workflow sleep tool when turnPolicy is queue", async () => {
    const prompts: string[] = [];
    const agent = await createAgent({
      instructions: "Test",
      model: markMockModel(
        createScriptedModel(
          [
            { toolCall: { input: { seconds: 0.05 }, name: "sleep" } },
            (options) => {
              prompts.push(JSON.stringify(options.prompt));
              return "Sleep finished.";
            },
            (options) => {
              prompts.push(JSON.stringify(options.prompt));
              return "Queued turn finished.";
            },
          ],
          { chunkDelayInMs: null },
        ).model,
      ),
      modelContextWindowTokens: 128_000,
      name: "workflow-sleep-queue-agent",
      tools: { sleep },
    });
    const storage = createMemoryStorage();
    const rt = createLocalRuntime({ agent }, { storage });
    runtimes.push(rt);

    const handle = await rt.createSession({
      adapter: testAdapter,
      auth: alice,
      input: { message: "short sleep" },
    });

    let settledCount = 0;
    for await (const event of await rt.getEventStream(handle.sessionId, { follow: true })) {
      if (event.type === "call.requested" && event.data.capability.name === "sleep") {
        await rt.dispatchSession({
          command: {
            auth: alice,
            delivery: deliveryFor("queue-after-sleep"),
            kind: "send",
            payload: { message: "queued after sleep" },
            turnPolicy: "queue",
          },
          sessionId: handle.sessionId,
        });
      }
      if (event.type === "turn.settled") {
        settledCount += 1;
        if (settledCount === 2) break;
      }
    }
    await rt.idle();

    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toContain("waitedSeconds");
    expect(prompts[0]).not.toContain("queued after sleep");
    expect(prompts[1]).toContain("queued after sleep");
  });

  it("allows cancelling a recovering session without waiting for the recovered turn to finish", async () => {
    const entered = Promise.withResolvers<void>();
    const recoveredEntered = Promise.withResolvers<void>();
    let calls = 0;
    const agent = await createAgent({
      instructions: "Test",
      model: markMockModel(
        createScriptedModel(async (options) => {
          calls += 1;
          if (calls === 1) {
            entered.resolve();
          } else {
            recoveredEntered.resolve();
          }
          await new Promise<never>((_resolve, reject) => {
            if (options.abortSignal?.aborted) {
              reject(options.abortSignal.reason ?? new Error("aborted"));
              return;
            }
            options.abortSignal?.addEventListener(
              "abort",
              () => reject(options.abortSignal?.reason ?? new Error("aborted")),
              { once: true },
            );
          });
          return "unreachable";
        }).model,
      ),
      modelContextWindowTokens: 128_000,
      name: "recovery-cancel-agent",
    });
    const storage = createMemoryStorage();
    const rt = createLocalRuntime({ agent }, { disposeGraceMs: 50, storage });
    runtimes.push(rt);

    const handle = await rt.createSession({
      adapter: testAdapter,
      auth: alice,
      input: { message: "Start" },
    });
    await entered.promise;

    await rt.dispatchSession({
      command: {
        auth: alice,
        delivery: deliveryFor("queued-for-recovery"),
        kind: "send",
        payload: { message: "long recovered turn" },
        turnPolicy: "queue",
      },
      sessionId: handle.sessionId,
    });
    await rt.dispose();
    runtimes.pop();

    const reloaded = createLocalRuntime({ agent }, { storage });
    runtimes.push(reloaded);
    await recoveredEntered.promise;

    await reloaded.dispatchSession({
      command: { deliveryId: "cancel-recovered-turn", kind: "cancel" },
      sessionId: handle.sessionId,
    });
    await reloaded.idle();

    const outcomes: string[] = [];
    for await (const event of await reloaded.getEventStream(handle.sessionId, { follow: false })) {
      if (event.type === "turn.settled") outcomes.push(event.data.outcome);
    }
    expect(outcomes).toContain("cancelled");
  });

  it("restores a future wake timer during startup recovery for a parked durable sleep", async () => {
    const storage = createMemoryStorage();
    const prompts: string[] = [];
    const agent = await createAgent({
      instructions: "Test",
      model: markMockModel(
        createScriptedModel(
          [
            (options) => {
              prompts.push(JSON.stringify(options.prompt));
              return "First turn.";
            },
            (options) => {
              prompts.push(JSON.stringify(options.prompt));
              return "Woken turn.";
            },
          ],
          { chunkDelayInMs: null },
        ).model,
      ),
      modelContextWindowTokens: 128_000,
      name: "recovery-wake-agent",
    });
    const rt = createLocalRuntime({ agent }, { storage });
    runtimes.push(rt);

    const handle = await rt.createSession({
      adapter: testAdapter,
      auth: alice,
      input: { message: "start" },
    });
    await rt.idle();
    expect(prompts).toHaveLength(1);

    const entry = await storage.get(sessionStorageKey(handle.sessionId));
    const record = JSON.parse(entry!.value) as SessionRecord;
    await storage.cas(
      sessionStorageKey(handle.sessionId),
      entry!.version,
      JSON.stringify({ ...record, wakeAt: Date.now() + 200 }),
    );

    await rt.dispose();
    runtimes.pop();

    const reloaded = createLocalRuntime({ agent }, { storage });
    runtimes.push(reloaded);
    await expect
      .poll(async () => (await readStoredRecord(storage, handle.sessionId))?.wakeAt, {
        interval: 25,
        timeout: 3000,
      })
      .toBeUndefined();
    await reloaded.idle();
  });

  it("purges a recovered zero-retention session when it ends after a runtime reload", async () => {
    const storage = createMemoryStorage();
    const agent = await createAgent({
      instructions: "Test",
      experimental: { workflow: { retention: 0 } },
      model: markMockModel(
        createScriptedModel(["First.", "Second."], { chunkDelayInMs: null }).model,
      ),
      modelContextWindowTokens: 128_000,
      name: "zero-retention-recovery-agent",
    });
    const rt = createLocalRuntime({ agent }, { storage });
    runtimes.push(rt);

    const handle = await rt.createSession({
      adapter: testAdapter,
      auth: alice,
      input: { message: "first" },
    });
    await rt.idle();
    expect(await readStoredRecord(storage, handle.sessionId)).toBeDefined();

    await rt.dispose();
    runtimes.pop();

    const reloaded = createLocalRuntime({ agent }, { storage });
    runtimes.push(reloaded);
    expect(await readStoredRecord(storage, handle.sessionId)).toBeDefined();
    await reloaded.dispatchSession({
      command: { deliveryId: "reset-after-reload", kind: "reset", reason: "test" },
      sessionId: handle.sessionId,
    });
    await reloaded.idle();
    await expect
      .poll(async () => await readStoredRecord(storage, handle.sessionId))
      .toBeUndefined();
  });
});
