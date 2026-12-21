import { defineResumableTool } from "#hosts/fenced/durable-tools.js";
import { DEFAULT_SLEEP } from "#tools/core-default-tools.js";
import { toInterruptibleToolModelOutput } from "#tools/schema.js";
import { sessionTables } from "#protocol/session-projection/session-view.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { createMemoryStorage } from "#hosts/fenced/storage.js";
import type { RuntimeAgentDefinition } from "#hosts/runtime/blueprint.js";
import { createAgent } from "#hosts/runtime/create-runtime.js";
import {
  indexedDb,
  memory,
  storage as storageStrategy,
  type SessionPubSub,
} from "#hosts/runtime/fenced-strategy.js";
import type {
  IndexedDbFactory,
  IndexedDbOpenRequest,
  IndexedDbRequest,
  IndexedDbTransaction,
} from "#hosts/runtime/indexeddb-storage.js";
import { createSqliteStorage } from "#hosts/fenced/sqlite-storage.js";
import type { EveRuntime, SessionStrategy } from "#hosts/runtime/types.js";
import { vercel } from "#hosts/runtime/world-strategy.js";
import { registerStreamContractChecker } from "#protocol/session-events/checker.js";
import { captureConsoleOutput } from "#testing/log-records.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { createSimulatedWorld } from "#testing/simulated-world.js";
import { defineTool } from "#tools/definition.js";

type AllStrategyKind = "memory" | "sqlite" | "indexedDb" | "storage" | "vercel";
type MultiWorkerStrategyKind = "sqlite" | "indexedDb" | "storage" | "vercel";
type LiveSyncStrategyKind = "indexedDb" | "storage" | "vercel";

const ALL_STRATEGIES: readonly AllStrategyKind[] = [
  "memory",
  "sqlite",
  "indexedDb",
  "storage",
  "vercel",
];
const MULTI_WORKER_STRATEGIES: readonly MultiWorkerStrategyKind[] = [
  "sqlite",
  "indexedDb",
  "storage",
  "vercel",
];
const LIVE_SYNC_STRATEGIES: readonly LiveSyncStrategyKind[] = ["indexedDb", "storage", "vercel"];

const LEASE_MS = 30_000;

interface MockWebLockManager {
  request<T>(
    name: string,
    options: { readonly ifAvailable?: boolean; readonly mode?: "exclusive" | "shared" },
    callback: (lock: unknown) => Promise<T> | T,
  ): Promise<T>;
  heldNames(): Set<string>;
  dropLocks(names: Iterable<string>): void;
}

function createFakeIndexedDbFactory(): IndexedDbFactory {
  const databases = new Map<string, { readonly rows: Map<string, unknown>; stores: Set<string> }>();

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
        let entry = databases.get(name);
        const created = entry === undefined;
        if (entry === undefined) {
          entry = { rows: new Map(), stores: new Set() };
          databases.set(name, entry);
        }
        const { rows, stores } = entry;
        const db = {
          close() {},
          createObjectStore(storeName: string) {
            stores.add(storeName);
            return {};
          },
          objectStoreNames: {
            contains: (storeName: string) => stores.has(storeName),
          },
          transaction(): IndexedDbTransaction {
            let pending = 0;
            let completed = false;
            const checkComplete = () => {
              if (completed || pending > 0) return;
              completed = true;
              tx.oncomplete?.(undefined);
            };
            const enqueue = <T>(run: () => T): IndexedDbRequest<T> => {
              pending += 1;
              const request: IndexedDbRequest<T> = {
                error: null,
                onerror: null,
                onsuccess: null,
                result: undefined as T,
              };
              queueMicrotask(() => {
                const value = run();
                Object.defineProperty(request, "result", { value });
                request.onsuccess?.(undefined);
                pending -= 1;
                queueMicrotask(checkComplete);
              });
              return request;
            };
            const tx: IndexedDbTransaction = {
              objectStore() {
                return {
                  delete(key: string) {
                    return enqueue(() => {
                      rows.delete(key);
                      return undefined;
                    });
                  },
                  get(key: string) {
                    return enqueue(() => {
                      const found = rows.get(key);
                      return found === undefined ? undefined : structuredClone(found);
                    });
                  },
                  getAllKeys() {
                    return enqueue(() => [...rows.keys()]);
                  },
                  put(row: unknown) {
                    return enqueue(() => {
                      const cloned = structuredClone(row) as { readonly key: string };
                      rows.set(cloned.key, cloned);
                      return undefined;
                    });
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

function createMockWebLockManager(): MockWebLockManager {
  const held = new Map<string, { readonly waiters: (() => void)[] }>();

  const releaseLock = (name: string, token: { readonly waiters: (() => void)[] }) => {
    if (held.get(name) !== token) return;
    held.delete(name);
    token.waiters.shift()?.();
  };

  return {
    dropLocks(names) {
      for (const name of names) {
        const token = held.get(name);
        if (token !== undefined) releaseLock(name, token);
      }
    },
    heldNames() {
      return new Set(held.keys());
    },
    async request<T>(
      name: string,
      options: { readonly ifAvailable?: boolean; readonly mode?: "exclusive" | "shared" },
      callback: (lock: unknown) => Promise<T> | T,
    ): Promise<T> {
      const mode = options?.mode ?? "exclusive";
      if (options?.ifAvailable === true) {
        if (held.has(name)) {
          return await callback(null);
        }
        const token = { waiters: [] as (() => void)[] };
        held.set(name, token);
        try {
          return await callback({ mode, name });
        } finally {
          releaseLock(name, token);
        }
      }
      while (held.has(name)) {
        const owner = held.get(name)!;
        await new Promise<void>((resolve) => {
          owner.waiters.push(resolve);
        });
      }
      const token = { waiters: [] as (() => void)[] };
      held.set(name, token);
      try {
        return await callback({ mode, name });
      } finally {
        releaseLock(name, token);
      }
    },
  };
}

interface MockBroadcastChannelInstance {
  onmessage: ((event: { readonly data?: unknown }) => void) | null;
  postMessage(data: unknown): void;
  close(): void;
}

function createMockBroadcastChannelCtor(): new (name: string) => MockBroadcastChannelInstance {
  const channels = new Map<string, Set<MockBroadcastChannelInstance>>();

  return class MockBroadcastChannel implements MockBroadcastChannelInstance {
    onmessage: ((event: { readonly data?: unknown }) => void) | null = null;
    private closed = false;
    private readonly name: string;
    private readonly peers: Set<MockBroadcastChannelInstance>;

    constructor(name: string) {
      this.name = name;
      let set = channels.get(name);
      if (set === undefined) {
        set = new Set();
        channels.set(name, set);
      }
      this.peers = set;
      set.add(this);
    }

    postMessage(data: unknown): void {
      if (this.closed) return;
      for (const peer of Array.from(this.peers)) {
        if (peer === this) continue;
        queueMicrotask(() => {
          peer.onmessage?.({ data });
        });
      }
    }

    close(): void {
      this.closed = true;
      this.onmessage = null;
      this.peers.delete(this);
      if (this.peers.size === 0) channels.delete(this.name);
    }
  };
}

function createSharedPubSubBus(): () => SessionPubSub {
  const subscribers = new Map<string, Set<() => void>>();

  return () => {
    const own = new Set<() => void>();
    return {
      close() {
        for (const unsub of own) unsub();
        own.clear();
      },
      publish(sessionId) {
        const set = subscribers.get(sessionId);
        if (set === undefined) return;
        for (const notify of Array.from(set)) {
          queueMicrotask(() => notify());
        }
      },
      subscribe(sessionId, onNotify) {
        let set = subscribers.get(sessionId);
        if (set === undefined) {
          set = new Set();
          subscribers.set(sessionId, set);
        }
        set.add(onNotify);
        const unsub = () => {
          set.delete(onNotify);
          if (set.size === 0) subscribers.delete(sessionId);
          own.delete(unsub);
        };
        own.add(unsub);
        return unsub;
      },
    };
  };
}

function installBrowserGlobals(input: {
  readonly indexedDB: IndexedDbFactory;
  readonly locks: MockWebLockManager;
  readonly BroadcastChannel: new (name: string) => MockBroadcastChannelInstance;
}): () => void {
  const prevIndexedDb = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
  const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const prevBroadcastChannel = Object.getOwnPropertyDescriptor(globalThis, "BroadcastChannel");

  Object.defineProperty(globalThis, "indexedDB", {
    configurable: true,
    value: input.indexedDB,
    writable: true,
  });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      ...(typeof globalThis.navigator === "object" && globalThis.navigator !== null
        ? globalThis.navigator
        : {}),
      locks: input.locks,
    },
    writable: true,
  });
  Object.defineProperty(globalThis, "BroadcastChannel", {
    configurable: true,
    value: input.BroadcastChannel,
    writable: true,
  });

  return () => {
    if (prevIndexedDb === undefined) delete (globalThis as Record<string, unknown>).indexedDB;
    else Object.defineProperty(globalThis, "indexedDB", prevIndexedDb);

    if (prevNavigator === undefined) delete (globalThis as Record<string, unknown>).navigator;
    else Object.defineProperty(globalThis, "navigator", prevNavigator);

    if (prevBroadcastChannel === undefined) {
      delete (globalThis as Record<string, unknown>).BroadcastChannel;
    } else {
      Object.defineProperty(globalThis, "BroadcastChannel", prevBroadcastChannel);
    }
  };
}

interface StrategyFixture {
  readonly kind: AllStrategyKind;
  readonly supportsImmediateLivenessDrop: boolean;
  readonly supportsLivePush: boolean;
  createStrategy(opts?: { readonly leaseMs?: number }): SessionStrategy;
  advanceClock(ms: number): void;
  now(): number;
  simulateWorkerCrash(workerLocks: ReadonlySet<string>): void;
  snapshotLocks(): Set<string>;
  cleanup(): Promise<void>;
}

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createStrategyFixture(
  kind: AllStrategyKind,
  deps?: {
    readonly createMemoryStorageFn?: typeof createMemoryStorage;
    readonly createSimulatedWorldFn?: typeof createSimulatedWorld;
    readonly createSqliteStorageFn?: typeof createSqliteStorage;
    readonly indexedDbFn?: typeof indexedDb;
    readonly memoryFn?: typeof memory;
    readonly storageFn?: typeof storageStrategy;
    readonly vercelFn?: typeof vercel;
  },
): StrategyFixture {
  const mkMemory = deps?.memoryFn ?? memory;
  const mkSqliteStore = deps?.createSqliteStorageFn ?? createSqliteStorage;
  const mkIndexedDb = deps?.indexedDbFn ?? indexedDb;
  const mkStorage = deps?.storageFn ?? storageStrategy;
  const mkVercel = deps?.vercelFn ?? vercel;
  const mkMemoryStore = deps?.createMemoryStorageFn ?? createMemoryStorage;
  const mkSimWorld = deps?.createSimulatedWorldFn ?? createSimulatedWorld;

  let clock = 100_000;
  const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => clock);
  const teardowns: (() => Promise<void> | void)[] = [
    () => {
      nowSpy.mockRestore();
    },
  ];

  if (kind === "memory") {
    return {
      advanceClock(ms) {
        clock += ms;
      },
      async cleanup() {
        for (const fn of teardowns.reverse()) await fn();
      },
      createStrategy() {
        return mkMemory();
      },
      kind,
      now: () => clock,
      simulateWorkerCrash() {
        clock += LEASE_MS + 5_000;
      },
      snapshotLocks: () => new Set(),
      supportsImmediateLivenessDrop: false,
      supportsLivePush: false,
    };
  }

  if (kind === "sqlite") {
    const dir = createTempDir("eve-strategy-conform-sql-");
    const dbPath = join(dir, "sessions.db");
    return {
      advanceClock(ms) {
        clock += ms;
      },
      async cleanup() {
        for (const fn of teardowns.reverse()) await fn();
      },
      createStrategy(opts) {
        return mkStorage(mkSqliteStore(dbPath), { leaseMs: opts?.leaseMs ?? LEASE_MS });
      },
      kind,
      now: () => clock,
      simulateWorkerCrash() {
        clock += LEASE_MS + 5_000;
      },
      snapshotLocks: () => new Set(),
      supportsImmediateLivenessDrop: false,
      supportsLivePush: false,
    };
  }

  if (kind === "indexedDb") {
    const idbFactory = createFakeIndexedDbFactory();
    const lockManager = createMockWebLockManager();
    const BroadcastChannelCtor = createMockBroadcastChannelCtor();
    const restoreGlobals = installBrowserGlobals({
      BroadcastChannel: BroadcastChannelCtor,
      indexedDB: idbFactory,
      locks: lockManager,
    });
    teardowns.push(restoreGlobals);
    const dbName = `eve-conform-${crypto.randomUUID()}`;

    return {
      advanceClock(ms) {
        clock += ms;
      },
      async cleanup() {
        for (const fn of teardowns.reverse()) await fn();
      },
      createStrategy(opts) {
        return mkIndexedDb({ databaseName: dbName, leaseMs: opts?.leaseMs ?? LEASE_MS });
      },
      kind,
      now: () => clock,
      simulateWorkerCrash(workerLocks) {
        lockManager.dropLocks(workerLocks);
      },
      snapshotLocks: () => lockManager.heldNames(),
      supportsImmediateLivenessDrop: true,
      supportsLivePush: true,
    };
  }

  if (kind === "storage") {
    const sharedKv = mkMemoryStore();
    const createPubSub = createSharedPubSubBus();

    return {
      advanceClock(ms) {
        clock += ms;
      },
      async cleanup() {
        for (const fn of teardowns.reverse()) await fn();
      },
      createStrategy(opts) {
        return mkStorage(sharedKv, {
          leaseMs: opts?.leaseMs ?? LEASE_MS,
          pubsub: createPubSub(),
        });
      },
      kind,
      now: () => clock,
      simulateWorkerCrash() {
        clock += LEASE_MS + 5_000;
      },
      snapshotLocks: () => new Set(),
      supportsImmediateLivenessDrop: false,
      supportsLivePush: true,
    };
  }

  const simWorld = mkSimWorld({ now: () => clock });
  return {
    advanceClock(ms) {
      clock += ms;
    },
    async cleanup() {
      for (const fn of teardowns.reverse()) await fn();
    },
    createStrategy() {
      return mkVercel({ world: simWorld.world });
    },
    kind,
    now: () => clock,
    simulateWorkerCrash() {
      clock += LEASE_MS + 5_000;
    },
    snapshotLocks: () => new Set(),
    supportsImmediateLivenessDrop: false,
    supportsLivePush: true,
  };
}

function diffLocks(before: ReadonlySet<string>, after: ReadonlySet<string>): Set<string> {
  const added = new Set<string>();
  for (const name of after) {
    if (!before.has(name)) added.add(name);
  }
  return added;
}

async function waitUntil(predicate: () => Promise<boolean> | boolean, timeoutMs = 10_000) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms.`);
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { force: true, recursive: true });
  }
});

describe("runtime strategy conformance battery", () => {
  describe("dead-owner lease takeover", () => {
    it.each(MULTI_WORKER_STRATEGIES)(
      "steals dead-owner lease immediately via wakeDueSessions() and settles interrupted calls with zero duplicate side effects on %s()",
      async (kind) => {
        captureConsoleOutput();
        const fixture = createStrategyFixture(kind);
        let sideEffects = 0;
        const enteredTool = Promise.withResolvers<void>();
        const releaseZombieTool = Promise.withResolvers<void>();
        const workerBModel = createScriptedModel(["Recovered cleanly after crash."]);

        const workerAModel = createScriptedModel([
          { toolCall: { id: "charge-1", input: { amount: 50 }, name: "charge_card" } },
          "Zombie should never finish.",
        ]);

        const makeTool = () =>
          defineTool({
            description: "Charges a card once.",
            execute: async ({ amount }) => {
              sideEffects += 1;
              enteredTool.resolve();
              await releaseZombieTool.promise;
              return { amount, charged: true };
            },
            inputSchema: z.object({ amount: z.number() }),
          });

        const locksBeforeA = fixture.snapshotLocks();
        const workerA = createAgent(
          {
            instructions: "Charge card then confirm.",
            model: workerAModel.model,
            modelContextWindowTokens: 128_000,
            tools: { charge_card: makeTool() },
          },
          { storage: fixture.createStrategy() },
        );
        const workerALocks = diffLocks(locksBeforeA, fixture.snapshotLocks());

        const workerB = createAgent(
          {
            instructions: "Charge card then confirm.",
            model: workerBModel.model,
            modelContextWindowTokens: 128_000,
            tools: { charge_card: makeTool() },
          },
          { storage: fixture.createStrategy() },
        );

        try {
          expect(await workerB.wakeDueSessions()).toEqual([]);
          const sessionId = `takeover-wake-${kind}`;
          const deliveryA = await workerA.session(sessionId).send("Charge $50");
          const resultA = deliveryA.result().catch(() => undefined);
          await enteredTool.promise;
          expect(sideEffects).toBe(1);

          const clockBeforeTakeover = fixture.now();
          fixture.simulateWorkerCrash(workerALocks);
          if (fixture.supportsImmediateLivenessDrop) {
            expect(fixture.now()).toBe(clockBeforeTakeover);
          }

          expect(await workerB.wakeDueSessions()).toEqual([sessionId]);
          expect(sideEffects).toBe(1);

          const snap = await workerB.session(sessionId).snapshot();
          const latestTurnId = sessionTables(snap.view).session.latestTurnId;
          expect(latestTurnId).toBeDefined();
          expect(sessionTables(snap.view).turns[latestTurnId!]?.outcome).toBe("completed");
          expect(snap.events.some((ev) => ev.type === "turn.settled")).toBe(true);

          const recoveryPrompt = JSON.stringify(workerBModel.calls[0]?.prompt ?? []);
          expect(recoveryPrompt).toContain(
            "The step running this call was interrupted. The call may or may not have taken effect.",
          );

          releaseZombieTool.resolve();
          await resultA;
          expect(sideEffects).toBe(1);

          const snapAfterZombie = await workerB.session(sessionId).snapshot();
          expect(sessionTables(snapAfterZombie.view).turns[latestTurnId!]?.outcome).toBe(
            "completed",
          );
          expect(snapAfterZombie.events.length).toBe(snap.events.length);
        } finally {
          releaseZombieTool.resolve();
          await workerB.close();
          await workerA.close();
          await fixture.cleanup();
        }
      },
    );

    it.each(MULTI_WORKER_STRATEGIES)(
      "steals dead-owner lease immediately via send() and answers follow-up with zero duplicate side effects on %s()",
      async (kind) => {
        captureConsoleOutput();
        const fixture = createStrategyFixture(kind);
        let sideEffects = 0;
        const enteredTool = Promise.withResolvers<void>();
        const releaseZombieTool = Promise.withResolvers<void>();
        const workerAModel = createScriptedModel([
          { toolCall: { id: "charge-2", input: { amount: 75 }, name: "charge_card" } },
          "Zombie should never finish.",
        ]);
        const workerBModel = createScriptedModel(["Handled follow-up after takeover."]);

        const makeTool = () =>
          defineTool({
            description: "Charges a card once.",
            execute: async ({ amount }) => {
              sideEffects += 1;
              enteredTool.resolve();
              await releaseZombieTool.promise;
              return { amount, charged: true };
            },
            inputSchema: z.object({ amount: z.number() }),
          });

        const locksBeforeA = fixture.snapshotLocks();
        const workerA = createAgent(
          {
            instructions: "Charge card then confirm.",
            model: workerAModel.model,
            modelContextWindowTokens: 128_000,
            tools: { charge_card: makeTool() },
          },
          { storage: fixture.createStrategy() },
        );
        const workerALocks = diffLocks(locksBeforeA, fixture.snapshotLocks());

        const workerB = createAgent(
          {
            instructions: "Charge card then confirm.",
            model: workerBModel.model,
            modelContextWindowTokens: 128_000,
            tools: { charge_card: makeTool() },
          },
          { storage: fixture.createStrategy() },
        );

        try {
          expect(await workerB.wakeDueSessions()).toEqual([]);
          const sessionId = `takeover-send-${kind}`;
          const deliveryA = await workerA.session(sessionId).send("Charge $75");
          const resultA = deliveryA.result().catch(() => undefined);
          await enteredTool.promise;
          expect(sideEffects).toBe(1);

          fixture.simulateWorkerCrash(workerALocks);

          const deliveryB = await workerB.session(sessionId).send("Are you still there?");
          const resultB = await deliveryB.result();
          expect(resultB.status).toBe("completed");
          expect(resultB.reply).toBe("Handled follow-up after takeover.");
          expect(sideEffects).toBe(1);

          const promptB = JSON.stringify(workerBModel.calls[0]?.prompt ?? []);
          expect(promptB).toContain(
            "The step running this call was interrupted. The call may or may not have taken effect.",
          );
          expect(promptB).toContain("Are you still there?");

          releaseZombieTool.resolve();
          await resultA;
          expect(sideEffects).toBe(1);
        } finally {
          releaseZombieTool.resolve();
          await workerB.close();
          await workerA.close();
          await fixture.cleanup();
        }
      },
    );
  });

  describe("live-owner lease respect", () => {
    it.each(MULTI_WORKER_STRATEGIES)(
      "respects active owner lease without stealing and queues follow-up cleanly on %s()",
      async (kind) => {
        const fixture = createStrategyFixture(kind);
        const enteredTool = Promise.withResolvers<void>();
        const releaseTool = Promise.withResolvers<void>();
        let workerBModelCalls = 0;

        const workerAModel = createScriptedModel([
          { toolCall: { id: "hold-1", input: {}, name: "hold_step" } },
          "Worker A finished Turn 1.",
          "Worker A processed Worker B queued Turn 2.",
        ]);
        const workerBModel = createScriptedModel(() => {
          workerBModelCalls += 1;
          return "Worker B should never steal live owner lease.";
        });

        const holdTool = defineTool({
          description: "Holds the lease while Worker B probes.",
          execute: async () => {
            enteredTool.resolve();
            await releaseTool.promise;
            return { held: true };
          },
          inputSchema: z.object({}),
        });

        const workerA = createAgent(
          {
            instructions: "Complete turns cleanly.",
            model: workerAModel.model,
            modelContextWindowTokens: 128_000,
            tools: { hold_step: holdTool },
          },
          { storage: fixture.createStrategy() },
        );

        const workerB = createAgent(
          {
            instructions: "Complete turns cleanly.",
            model: workerBModel.model,
            modelContextWindowTokens: 128_000,
            tools: { hold_step: holdTool },
          },
          { storage: fixture.createStrategy() },
        );

        try {
          const sessionId = `live-owner-${kind}`;
          const deliveryA = await workerA.session(sessionId).send("Start turn 1");
          await enteredTool.promise;

          expect(await workerB.wakeDueSessions()).toEqual([]);

          const deliveryB = await workerB
            .session(sessionId)
            .send("Queued from Worker B", { turnPolicy: "queue" });

          expect(workerBModelCalls).toBe(0);

          releaseTool.resolve();
          const resultA = await deliveryA.result();
          expect(resultA.status).toBe("completed");
          expect(resultA.reply).toBe("Worker A finished Turn 1.");

          if (fixture.supportsLivePush) {
            const resultB = await deliveryB.result();
            expect(resultB.status).toBe("completed");
            expect(resultB.reply).toBe("Worker A processed Worker B queued Turn 2.");
          } else {
            await waitUntil(async () => {
              const snap = await workerB.session(sessionId).snapshot();
              return (
                Object.values(sessionTables(snap.view).turns).filter(
                  (t) => t.outcome === "completed",
                ).length === 2
              );
            });
          }

          expect(workerBModelCalls).toBe(0);
          expect(workerAModel.calls).toHaveLength(3);
          expect(JSON.stringify(workerAModel.calls[2]?.prompt ?? [])).toContain(
            "Queued from Worker B",
          );
        } finally {
          releaseTool.resolve();
          await workerB.close();
          await workerA.close();
          await fixture.cleanup();
        }
      },
    );

    it.each(MULTI_WORKER_STRATEGIES)(
      "respects active owner lease and delivers steering follow-up cleanly without stealing on %s()",
      async (kind) => {
        const fixture = createStrategyFixture(kind);
        const enteredTool = Promise.withResolvers<void>();
        const releaseTool = Promise.withResolvers<void>();
        let workerBModelCalls = 0;

        const workerAModel = createScriptedModel([
          { toolCall: { id: "hold-steer-1", input: {}, name: "hold_step" } },
          "Worker A absorbed steer from Worker B.",
        ]);
        const workerBModel = createScriptedModel(() => {
          workerBModelCalls += 1;
          return "Worker B must never run during live lease.";
        });

        const holdTool = defineTool({
          description: "Holds lease while Worker B steers.",
          execute: async () => {
            enteredTool.resolve();
            await releaseTool.promise;
            return { held: true };
          },
          inputSchema: z.object({}),
        });

        const workerA = createAgent(
          {
            instructions: "Complete turns cleanly.",
            model: workerAModel.model,
            modelContextWindowTokens: 128_000,
            tools: { hold_step: holdTool },
          },
          { storage: fixture.createStrategy() },
        );

        const workerB = createAgent(
          {
            instructions: "Complete turns cleanly.",
            model: workerBModel.model,
            modelContextWindowTokens: 128_000,
            tools: { hold_step: holdTool },
          },
          { storage: fixture.createStrategy() },
        );

        try {
          const sessionId = `live-owner-steer-${kind}`;
          const deliveryA = await workerA.session(sessionId).send("Start turn");
          await enteredTool.promise;

          const deliveryB = await workerB.session(sessionId).send("Steer from Worker B");
          expect(workerBModelCalls).toBe(0);

          releaseTool.resolve();
          const resultA = await deliveryA.result();
          expect(resultA.status).toBe("completed");
          expect(resultA.reply).toBe("Worker A absorbed steer from Worker B.");

          if (fixture.supportsLivePush) {
            const resultB = await deliveryB.result();
            expect(resultB.status).toBe("completed");
            expect(resultB.reply).toBe("Worker A absorbed steer from Worker B.");
          } else {
            await waitUntil(async () => {
              const snap = await workerB.session(sessionId).snapshot();
              return snap.events.some((ev) => ev.type === "turn.settled");
            });
          }

          expect(workerBModelCalls).toBe(0);
          expect(workerAModel.calls).toHaveLength(2);
          expect(JSON.stringify(workerAModel.calls[1]?.prompt ?? [])).toContain(
            "Steer from Worker B",
          );
        } finally {
          releaseTool.resolve();
          await workerB.close();
          await workerA.close();
          await fixture.cleanup();
        }
      },
    );
  });

  describe("cross-instance live sync (pubsub)", () => {
    it.each(LIVE_SYNC_STRATEGIES)(
      "streams committed lines live from Worker A to Worker B without polling on %s()",
      async (kind) => {
        registerStreamContractChecker();
        const fixture = createStrategyFixture(kind);

        const workerA = createAgent(
          {
            instructions: "Answer directly.",
            model: createScriptedModel(["Live cross-instance reply!"]).model,
            modelContextWindowTokens: 128_000,
          },
          { storage: fixture.createStrategy() },
        );
        const workerB = createAgent(
          {
            instructions: "Answer directly.",
            model: createScriptedModel(["Unused on B."]).model,
            modelContextWindowTokens: 128_000,
          },
          { storage: fixture.createStrategy() },
        );

        const streamAbort = new AbortController();
        try {
          const sessionId = `live-sync-${kind}`;
          const seenTypes: string[] = [];
          let settledText = "";

          const streamIterator = workerB
            .session(sessionId)
            .stream({ follow: true, signal: streamAbort.signal })
            [Symbol.asyncIterator]();
          const firstEventPromise = streamIterator.next();
          const streamDone = (async () => {
            try {
              let next = await firstEventPromise;
              while (!next.done) {
                const event = next.value;
                seenTypes.push(event.type);
                if (event.type === "content.completed" && typeof event.data.value === "string") {
                  settledText += event.data.value;
                }
                if (event.type === "turn.settled") {
                  streamAbort.abort();
                  break;
                }
                next = await streamIterator.next();
              }
            } finally {
              await streamIterator.return?.().catch(() => {});
            }
          })();

          const resultA = await (await workerA.session(sessionId).send("Ping B live")).result();
          await streamDone;

          expect(resultA.status).toBe("completed");
          expect(resultA.reply).toBe("Live cross-instance reply!");
          expect(seenTypes).toContain("turn.started");
          expect(seenTypes).toContain("turn.settled");
          expect(settledText).toContain("Live cross-instance reply!");
        } finally {
          streamAbort.abort();
          await workerB.close();
          await workerA.close();
          await fixture.cleanup();
        }
      },
    );
  });

  describe("workflow HITL parity (ask_question & sleep onSteer: cancel)", () => {
    it.each(ALL_STRATEGIES)(
      "withdraws parked ask_question cleanly and answers steer on %s()",
      async (kind) => {
        registerStreamContractChecker();
        const fixture = createStrategyFixture(kind);
        const scripted = createScriptedModel([
          {
            toolCall: {
              id: "ask-steer-1",
              input: {
                options: [
                  { description: "Blue theme", label: "Blue" },
                  { description: "Green theme", label: "Green" },
                ],
                question: "Which theme do you prefer?",
              },
              name: "ask_question",
            },
          },
          "Skipped the theme question and used dark mode as requested.",
        ]);

        const pickTheme = defineResumableTool<
          {
            readonly options: readonly { readonly description: string; readonly label: string }[];
            readonly question: string;
          },
          null,
          | { readonly answer: string; readonly status: "answered" }
          | { readonly status: "unavailable" }
        >({
          description: "Ask a strict-option question that withdraws on non-option steers.",
          inputSchema: z.object({
            options: z.array(z.object({ description: z.string(), label: z.string() })),
            question: z.string(),
          }),
          onCancel: () => ({ interrupted: true }),
          onSteer: "cancel",
          resume: (_state, event) =>
            event.kind === "answer" && !event.answer.unavailable
              ? {
                  done: {
                    answer: event.answer.optionId ?? event.answer.text ?? "",
                    status: "answered",
                  },
                }
              : { done: { status: "unavailable" } },
          start: ({ options, question }) => ({
            state: null,
            wait: {
              ask: {
                allowFreeform: false,
                display: "select",
                options: options.map((o) => ({
                  description: o.description,
                  id: o.label,
                  label: o.label,
                })),
                prompt: question,
              },
            },
          }),
          toModelOutput: toInterruptibleToolModelOutput,
        });

        const runtime = createAgent(
          {
            instructions: "Ask when unclear; follow user steers immediately.",
            model: scripted.model,
            modelContextWindowTokens: 128_000,
            tools: { ask_question: pickTheme },
          },
          { storage: fixture.createStrategy() },
        );

        try {
          const session = runtime.session(`hitl-ask-steer-${kind}`);
          const first = await (await session.send("Pick a theme")).result();
          expect(first.status).toBe("awaiting-input");
          expect(first.interactions).toHaveLength(1);
          expect(first.interactions[0]!.request.kind).toBe("question");
          const questionId = first.interactions[0]!.interactionId;

          const steered = await (
            await session.send("Never mind, just use dark mode instead")
          ).result();
          expect(steered.status).toBe("completed");
          expect(steered.reply).toBe("Skipped the theme question and used dark mode as requested.");

          const snap = await session.snapshot();
          expect(snap.pending).toEqual([]);
          expect(
            snap.events.some(
              (ev) =>
                ev.type === "interaction.settled" &&
                ev.data.interactionId === questionId &&
                ev.data.outcome === "withdrawn",
            ),
          ).toBe(true);

          const secondPrompt = JSON.stringify(scripted.calls[1]?.prompt ?? []);
          expect(secondPrompt).toContain(
            "Interrupted: the user sent a new message. Respond to that message instead.",
          );
          expect(secondPrompt).toContain("Never mind, just use dark mode instead");
        } finally {
          await runtime.close();
          await fixture.cleanup();
        }
      },
    );

    it.each(ALL_STRATEGIES)(
      "cancels parked sleep cleanly and answers steer without waiting for wakeAt on %s()",
      async (kind) => {
        registerStreamContractChecker();
        const fixture = createStrategyFixture(kind);
        const scripted = createScriptedModel([
          { toolCall: { id: "sleep-steer-1", input: { seconds: 60 }, name: "sleep" } },
          "Woke up immediately and answered your steer.",
        ]);

        const runtime = createAgent(
          {
            instructions: "Sleep when requested; cancel sleep if steered.",
            model: scripted.model,
            modelContextWindowTokens: 128_000,
            tools: { sleep: DEFAULT_SLEEP },
          },
          { storage: fixture.createStrategy() },
        );

        try {
          const session = runtime.session(`hitl-sleep-steer-${kind}`);
          const d1 = await session.send("Wait 60 seconds");
          const r1Promise = d1.result();

          await waitUntil(async () => {
            const snap = await session.snapshot();
            return Object.values(sessionTables(snap.view).calls).some(
              (call) => call.capability.name === "sleep" && call.status !== "settled",
            );
          });

          const d2 = await session.send("Actually wake up right now");
          const [r1, r2] = await Promise.all([r1Promise, d2.result()]);

          expect(r1.status).toBe("completed");
          expect(r2.status).toBe("completed");
          expect(r2.reply).toBe("Woke up immediately and answered your steer.");

          const secondPrompt = JSON.stringify(scripted.calls[1]?.prompt ?? []);
          expect(secondPrompt).toContain(
            "Interrupted: the user sent a new message. Respond to that message instead.",
          );
          expect(secondPrompt).toContain("Actually wake up right now");

          expect(await runtime.wakeDueSessions()).toEqual([]);
        } finally {
          await runtime.close();
          await fixture.cleanup();
        }
      },
    );
  });

  describe("fallback async-context concurrency (!hasNativeAsyncContext)", () => {
    interface FallbackModules {
      readonly createCoreSession: typeof import("#embed/core-session.js").createCoreSession;
      readonly createMemoryStorage: typeof import("#hosts/fenced/storage.js").createMemoryStorage;
      readonly createAgent: typeof import("#hosts/runtime/create-runtime.js").createAgent;
      readonly createScriptedModel: typeof import("#testing/scripted-model.js").createScriptedModel;
      readonly createSimulatedWorld: typeof import("#testing/simulated-world.js").createSimulatedWorld;
      readonly createSqliteStorage: typeof import("#hosts/fenced/sqlite-storage.js").createSqliteStorage;
      readonly defineResumableTool: typeof import("#hosts/fenced/durable-tools.js").defineResumableTool;
      readonly defineTool: typeof import("#tools/definition.js").defineTool;
      readonly indexedDb: typeof import("#hosts/runtime/fenced-strategy.js").indexedDb;
      readonly memory: typeof import("#hosts/runtime/fenced-strategy.js").memory;
      readonly storage: typeof import("#hosts/runtime/fenced-strategy.js").storage;
      readonly vercel: typeof import("#hosts/runtime/world-strategy.js").vercel;
    }

    let mods!: FallbackModules;
    let restoreAsyncContext!: () => void;

    beforeAll(async () => {
      const { eveGlobalRegistry } = await import("#shared/eve-global.js");
      const registry = eveGlobalRegistry();
      const ctxKey = "eve.context-storage";
      const globalRecord = globalThis as Record<PropertyKey, unknown>;
      const prevContextStorage = registry.get(ctxKey);
      const prevAls = Object.getOwnPropertyDescriptor(globalThis, "AsyncLocalStorage");
      const prevAsyncContext = Object.getOwnPropertyDescriptor(globalThis, "AsyncContext");
      const origGetBuiltinModule = process.getBuiltinModule;

      registry.delete(ctxKey);
      delete globalRecord.AsyncLocalStorage;
      delete globalRecord.AsyncContext;
      process.getBuiltinModule = ((id: string) =>
        id === "node:async_hooks"
          ? undefined
          : origGetBuiltinModule?.call(process, id)) as typeof process.getBuiltinModule;
      vi.resetModules();

      restoreAsyncContext = () => {
        process.getBuiltinModule = origGetBuiltinModule;
        if (prevAls === undefined) delete globalRecord.AsyncLocalStorage;
        else Object.defineProperty(globalThis, "AsyncLocalStorage", prevAls);
        if (prevAsyncContext === undefined) delete globalRecord.AsyncContext;
        else Object.defineProperty(globalThis, "AsyncContext", prevAsyncContext);
        if (prevContextStorage === undefined) registry.delete(ctxKey);
        else registry.set(ctxKey, prevContextStorage);
        vi.resetModules();
      };

      const container = await import("#context/container.js");
      expect(container.hasNativeAsyncContext).toBe(false);

      const [
        coreSessionMod,
        durableToolsMod,
        storageMod,
        createRuntimeMod,
        scriptedMod,
        simWorldMod,
        toolMod,
        fencedStratMod,
        sqliteMod,
        worldStratMod,
      ] = await Promise.all([
        import("#embed/core-session.js"),
        import("#hosts/fenced/durable-tools.js"),
        import("#hosts/fenced/storage.js"),
        import("#hosts/runtime/create-runtime.js"),
        import("#testing/scripted-model.js"),
        import("#testing/simulated-world.js"),
        import("#tools/definition.js"),
        import("#hosts/runtime/fenced-strategy.js"),
        import("#hosts/fenced/sqlite-storage.js"),
        import("#hosts/runtime/world-strategy.js"),
      ]);

      mods = {
        createCoreSession: coreSessionMod.createCoreSession,
        createMemoryStorage: storageMod.createMemoryStorage,
        createAgent: createRuntimeMod.createAgent,
        createScriptedModel: scriptedMod.createScriptedModel,
        createSimulatedWorld: simWorldMod.createSimulatedWorld,
        createSqliteStorage: sqliteMod.createSqliteStorage,
        defineResumableTool: durableToolsMod.defineResumableTool,
        defineTool: toolMod.defineTool,
        indexedDb: fencedStratMod.indexedDb,
        memory: fencedStratMod.memory,
        storage: fencedStratMod.storage,
        vercel: worldStratMod.vercel,
      };
    });

    afterAll(() => {
      restoreAsyncContext?.();
    });

    it.each(ALL_STRATEGIES)(
      "interleaves concurrent multi-step sessions cleanly without scope collision on %s()",
      async (kind) => {
        const fixture = createStrategyFixture(kind, {
          createMemoryStorageFn: mods.createMemoryStorage,
          createSimulatedWorldFn: mods.createSimulatedWorld,
          createSqliteStorageFn: mods.createSqliteStorage,
          indexedDbFn: mods.indexedDb,
          memoryFn: mods.memory,
          storageFn: mods.storage,
          vercelFn: mods.vercel,
        });

        const stepOrder: string[] = [];
        const s1Step1Entered = Promise.withResolvers<void>();
        const releaseS1Step1 = Promise.withResolvers<void>();
        let s1Calls = 0;

        const runtime: EveRuntime = mods.createAgent(
          {
            instructions: "Execute tools per session.",
            model: mods.createScriptedModel((options) => {
              const promptText = JSON.stringify(options.prompt);
              if (promptText.includes("Session Two")) {
                stepOrder.push("s2:model");
                return "S2 complete";
              }
              s1Calls += 1;
              if (s1Calls === 1) {
                stepOrder.push("s1:step1");
                return { toolCall: { id: "s1-t1", input: {}, name: "slow_step" } };
              }
              stepOrder.push("s1:step2");
              return "S1 complete";
            }).model,
            modelContextWindowTokens: 128_000,
            tools: {
              slow_step: mods.defineTool({
                description: "Pauses briefly.",
                execute: async () => {
                  s1Step1Entered.resolve();
                  await releaseS1Step1.promise;
                  return { ok: true };
                },
                inputSchema: z.object({}),
              }),
            },
          },
          { storage: fixture.createStrategy() },
        );

        try {
          const d1 = await runtime.session(`fb-conc-1-${kind}`).send("Session One");
          await s1Step1Entered.promise;

          const d2 = await runtime.session(`fb-conc-2-${kind}`).send("Session Two");
          releaseS1Step1.resolve();

          const [r1, r2] = await Promise.all([d1.result(), d2.result()]);
          expect(r1.status).toBe("completed");
          expect(r1.reply).toBe("S1 complete");
          expect(r2.status).toBe("completed");
          expect(r2.reply).toBe("S2 complete");
          expect(stepOrder).toEqual(["s1:step1", "s2:model", "s1:step2"]);
        } finally {
          releaseS1Step1.resolve();
          await runtime.close();
          await fixture.cleanup();
        }
      },
    );

    it.each(["memory", "sqlite", "indexedDb", "storage", "vercel"] as const)(
      "yields background wakeDueSessions() to foreground send() priority on %s()",
      async (kind) => {
        const fixture = createStrategyFixture(kind, {
          createMemoryStorageFn: mods.createMemoryStorage,
          createSimulatedWorldFn: mods.createSimulatedWorld,
          createSqliteStorageFn: mods.createSqliteStorage,
          indexedDbFn: mods.indexedDb,
          memoryFn: mods.memory,
          storageFn: mods.storage,
          vercelFn: mods.vercel,
        });

        const executionOrder: string[] = [];
        const holderEntered = Promise.withResolvers<void>();
        const releaseHolder = Promise.withResolvers<void>();
        let bgCalls = 0;
        let holderCalls = 0;

        const runtime = mods.createAgent(
          {
            instructions: "Run according to prompt.",
            model: mods.createScriptedModel((options) => {
              const promptText = JSON.stringify(options.prompt);
              if (promptText.includes("BG_SLEEP")) {
                bgCalls += 1;
                if (bgCalls === 1) {
                  return { toolCall: { id: "bg-slp", input: {}, name: "bg_wait" } };
                }
                return "Background finished.";
              }
              if (promptText.includes("HOLD_SCOPE")) {
                holderCalls += 1;
                if (holderCalls === 1) {
                  return { toolCall: { id: "hold-1", input: {}, name: "hold_scope" } };
                }
                return "Holder finished.";
              }
              if (promptText.includes("FG_URGENT")) {
                executionOrder.push("foreground");
                return "Foreground finished.";
              }
              return "Unexpected prompt.";
            }).model,
            modelContextWindowTokens: 128_000,
            tools: {
              bg_wait: mods.defineResumableTool({
                description: "Sleeps then records background resume on step 1.",
                inputSchema: z.object({}),
                onSteer: "keep",
                resume: () => {
                  executionOrder.push("background");
                  return { done: { resumed: true } };
                },
                start: (_input, ctx) => ({ state: null, wait: { wakeAt: ctx.now() + 5_000 } }),
              }),
              hold_scope: mods.defineTool({
                description: "Holds fallback exclusive scope.",
                execute: async () => {
                  executionOrder.push("holder");
                  holderEntered.resolve();
                  await releaseHolder.promise;
                  return { ok: true };
                },
                inputSchema: z.object({}),
              }),
            },
          },
          { storage: fixture.createStrategy() },
        );

        try {
          const bgSessionId = `fb-prio-bg-${kind}`;
          const bgDelivery = await runtime.session(bgSessionId).send("BG_SLEEP");
          const bgResultPromise = bgDelivery.result();

          await waitUntil(async () => {
            const snap = await runtime.session(bgSessionId).snapshot();
            return Object.values(sessionTables(snap.view).calls).some(
              (c) => c.capability.name === "bg_wait" && c.status !== "settled",
            );
          });

          fixture.advanceClock(6_000);

          const holderDelivery = await runtime.session(`fb-prio-holder-${kind}`).send("HOLD_SCOPE");
          await holderEntered.promise;

          const wakePromise = runtime.wakeDueSessions();
          await new Promise((resolve) => setTimeout(resolve, 25));

          const fgDelivery = await runtime.session(`fb-prio-fg-${kind}`).send("FG_URGENT");
          await new Promise((resolve) => setTimeout(resolve, 25));

          releaseHolder.resolve();
          const [holderRes, fgRes, woken, bgRes] = await Promise.all([
            holderDelivery.result(),
            fgDelivery.result(),
            wakePromise,
            bgResultPromise,
          ]);

          expect(holderRes.status).toBe("completed");
          expect(fgRes.status).toBe("completed");
          expect(fgRes.reply).toBe("Foreground finished.");
          expect(woken).toEqual([bgSessionId]);
          expect(bgRes.status).toBe("completed");
          expect(bgRes.reply).toBe("Background finished.");
          expect(executionOrder.indexOf("foreground")).toBeLessThan(
            executionOrder.indexOf("background"),
          );
        } finally {
          releaseHolder.resolve();
          await runtime.close();
          await fixture.cleanup();
        }
      },
    );

    it("completes nested and parallel subagents without deadlocking under fallback async context", async () => {
      const fixture = createStrategyFixture("indexedDb", {
        createMemoryStorageFn: mods.createMemoryStorage,
        createSimulatedWorldFn: mods.createSimulatedWorld,
        createSqliteStorageFn: mods.createSqliteStorage,
        indexedDbFn: mods.indexedDb,
        memoryFn: mods.memory,
        storageFn: mods.storage,
        vercelFn: mods.vercel,
      });

      let leafRuns = 0;
      const leafAgent = {
        description: "Leaf worker.",
        instructions: "Run leaf_op and reply.",
        model: mods.createScriptedModel((options) => {
          const promptText = JSON.stringify(options.prompt);
          if (promptText.includes('"leafDone":true')) return "Leaf done.";
          return { toolCall: { id: `leaf-op-${leafRuns + 1}`, input: {}, name: "leaf_op" } };
        }).model,
        modelContextWindowTokens: 128_000,
        tools: {
          leaf_op: mods.defineTool({
            description: "Leaf operation.",
            execute: async () => {
              leafRuns += 1;
              await Promise.resolve();
              return { leafDone: true, run: leafRuns };
            },
            inputSchema: z.object({}),
          }),
        },
      } satisfies RuntimeAgentDefinition;

      const middleAgent = {
        description: "Middle coordinator.",
        instructions: "Delegate to leaf.",
        model: mods.createScriptedModel((options) => {
          const promptText = JSON.stringify(options.prompt);
          if (promptText.includes("Leaf done.")) return "Middle got leaf result.";
          return {
            toolCall: {
              id: "mid-to-leaf",
              input: { prompt: "Run leaf" },
              name: "leaf",
            },
          };
        }).model,
        modelContextWindowTokens: 128_000,
        subagents: { leaf: leafAgent },
      } satisfies RuntimeAgentDefinition;

      const parallelWorker = {
        description: "Parallel worker.",
        instructions: "Echo briefly.",
        model: mods.createScriptedModel((options) => {
          const promptText = JSON.stringify(options.prompt);
          return promptText.includes("Task Alpha") ? "Alpha ready." : "Beta ready.";
        }).model,
        modelContextWindowTokens: 128_000,
      } satisfies RuntimeAgentDefinition;

      const rootAgent = {
        instructions: "Orchestrate nested and parallel subagents.",
        model: mods.createScriptedModel([
          {
            toolCalls: [
              {
                id: "par-1",
                input: { prompt: "Task Alpha" },
                name: "worker",
              },
              {
                id: "par-2",
                input: { prompt: "Task Beta" },
                name: "worker",
              },
            ],
          },
          {
            toolCall: {
              id: "nest-1",
              input: { prompt: "Coordinate nested work" },
              name: "middle",
            },
          },
          "All nested and parallel subagents finished.",
        ]).model,
        modelContextWindowTokens: 128_000,
        subagents: { middle: middleAgent, worker: parallelWorker },
      } satisfies RuntimeAgentDefinition;

      const runtime = mods.createAgent(rootAgent, { storage: fixture.createStrategy() });

      try {
        const result = await (
          await runtime.session("fb-subagents").send("Run nested and parallel tasks")
        ).result();
        expect(result.status).toBe("completed");
        expect(result.reply).toBe("All nested and parallel subagents finished.");
        expect(leafRuns).toBe(1);
      } finally {
        await runtime.close();
        await fixture.cleanup();
      }
    });

    it("aborts queued fallback async-context steps cleanly on AbortSignal without blocking other sessions", async () => {
      captureConsoleOutput();
      const holderEntered = Promise.withResolvers<void>();
      const releaseHolder = Promise.withResolvers<void>();
      let abortedSessionModelCalls = 0;

      const holderSession = mods.createCoreSession({
        agent: {
          model: mods.createScriptedModel([
            { toolCall: { id: "h-1", input: {}, name: "hold" } },
            "Holder done.",
          ]).model,
          modelContextWindowTokens: 128_000,
          tools: {
            hold: mods.defineTool({
              description: "Holds exclusive scope.",
              execute: async () => {
                holderEntered.resolve();
                await releaseHolder.promise;
                return { ok: true };
              },
              inputSchema: z.object({}),
            }),
          },
        },
        sessionId: "fb-abort-holder",
      });

      const queuedSession = mods.createCoreSession({
        agent: {
          model: mods.createScriptedModel(() => {
            abortedSessionModelCalls += 1;
            return "Should only run on retry.";
          }).model,
          modelContextWindowTokens: 128_000,
        },
        sessionId: "fb-abort-queued",
      });

      try {
        const holderPromise = holderSession.send("Hold the scope");
        await holderEntered.promise;

        const abortController = new AbortController();
        const abortReason = new Error("aborted while queued");
        const queuedPromise = queuedSession.send("Queued work", {
          abortSignal: abortController.signal,
        });
        await new Promise((resolve) => setTimeout(resolve, 20));

        abortController.abort(abortReason);
        await expect(queuedPromise).rejects.toThrow("aborted while queued");
        expect(abortedSessionModelCalls).toBe(0);

        releaseHolder.resolve();
        const holderRes = await holderPromise;
        expect(holderRes.settledTurn?.output).toBe("Holder done.");

        const retryRes = await queuedSession.send("Fresh turn after abort");
        expect(retryRes.settledTurn?.output).toBe("Should only run on retry.");
        expect(abortedSessionModelCalls).toBe(1);
      } finally {
        releaseHolder.resolve();
        holderSession.close();
        queuedSession.close();
      }
    });
  });
});
