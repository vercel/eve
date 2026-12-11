import { describe, expect, it } from "vitest";

import { createMemoryStorage, type SessionStorage } from "#hosts/fenced/storage.js";
import {
  CHANNEL_ROUTE_RECORD_VERSION,
  channelRouteStorageKey,
  createChannelRouteStore,
  MAX_CHANNEL_RECORD_BYTES,
  MAX_CHANNEL_STATE_DEPTH,
  MAX_CONSUMED_DELIVERIES,
  MAX_PERSISTED_DELIVERIES,
  MAX_PERSISTED_TURNS,
  parseChannelRouteRecord,
} from "#hosts/runtime/channel-route-store.js";
import { encryptedStorage } from "#hosts/storage/encryption.js";

const ALICE = {
  attributes: { org: "acme", roles: ["deployer"] },
  authenticator: "slack",
  principalId: "alice",
  principalType: "user",
  subject: "U_ALICE",
} as const;

const BOB = {
  attributes: {},
  authenticator: "slack",
  principalId: "bob",
  principalType: "user",
  subject: "U_BOB",
} as const;

describe("channel-route-store", () => {
  it("validates persisted records defensively and rejects corrupt, mismatched, forged, or oversized payloads", () => {
    const valid = {
      channel: "slack",
      consumedDeliveryIds: ["d_0"],
      deliveries: {
        d_1: { auth: ALICE, deliveryId: "d_1", statePatch: { room: "C1" } },
      },
      sessionAuth: ALICE,
      sessionId: "s1",
      sessionState: { posted: 1, room: "C1" },
      turns: {
        t_1: { auth: ALICE, state: { posted: 1, room: "C1" }, turnId: "t_1" },
      },
      v: CHANNEL_ROUTE_RECORD_VERSION,
    };

    expect(parseChannelRouteRecord(JSON.stringify(valid), "s1", "slack")).toEqual(valid);
    expect(parseChannelRouteRecord("{bad-json", "s1", "slack")).toBeUndefined();
    expect(
      parseChannelRouteRecord(JSON.stringify({ ...valid, v: 2 }), "s1", "slack"),
    ).toBeUndefined();
    expect(
      parseChannelRouteRecord(JSON.stringify({ ...valid, sessionId: "other" }), "s1", "slack"),
    ).toBeUndefined();
    expect(
      parseChannelRouteRecord(JSON.stringify({ ...valid, channel: "discord" }), "s1", "slack"),
    ).toBeUndefined();
    expect(
      parseChannelRouteRecord(
        JSON.stringify({
          ...valid,
          turns: { t_1: { auth: ALICE, state: { room: "C1" }, turnId: "t_mismatch" } },
        }),
        "s1",
        "slack",
      ),
    ).toBeUndefined();
    expect(
      parseChannelRouteRecord(
        JSON.stringify({
          ...valid,
          deliveries: { d_1: { auth: ALICE, deliveryId: "d_other", statePatch: {} } },
        }),
        "s1",
        "slack",
      ),
    ).toBeUndefined();
    expect(
      parseChannelRouteRecord(
        JSON.stringify({
          ...valid,
          sessionAuth: { ...ALICE, isAdmin: true },
        }),
        "s1",
        "slack",
      ),
    ).toBeUndefined();
    expect(
      parseChannelRouteRecord(
        JSON.stringify({
          ...valid,
          sessionAuth: {
            attributes: { role: 123 },
            authenticator: "slack",
            principalId: "a",
            principalType: "user",
          },
        }),
        "s1",
        "slack",
      ),
    ).toBeUndefined();
    expect(
      parseChannelRouteRecord(
        '{"v":1,"sessionId":"s1","channel":"slack","sessionState":{"__proto__":{"polluted":true}},"turns":{},"deliveries":{},"consumedDeliveryIds":[]}',
        "s1",
        "slack",
      ),
    ).toBeUndefined();
    expect(
      parseChannelRouteRecord(
        '{"v":1,"sessionId":"s1","channel":"slack","turns":{"constructor":{"turnId":"constructor"}},"deliveries":{},"consumedDeliveryIds":[]}',
        "s1",
        "slack",
      ),
    ).toBeUndefined();

    const oversized = JSON.stringify({
      ...valid,
      sessionState: { blob: "x".repeat(MAX_CHANNEL_RECORD_BYTES + 128) },
    });
    expect(parseChannelRouteRecord(oversized, "s1", "slack")).toBeUndefined();
  });

  it("prunes settled turns, blocks re-staging consumed deliveries, and bounds stored collections", async () => {
    const rawStorage = createMemoryStorage();
    const storeA = createChannelRouteStore(rawStorage, "chat");
    const storeB = createChannelRouteStore(rawStorage, "chat");
    const sessionId = "ch_chat_1";
    const key = channelRouteStorageKey(sessionId, "chat");

    expect(
      await storeA.stageDelivery(sessionId, "d_1", {
        auth: ALICE,
        statePatch: { count: 0, room: "C1" },
      }),
    ).toBe(true);
    expect(
      await storeB.stageDelivery(sessionId, "d_1", {
        auth: BOB,
        statePatch: { count: 99, room: "C_EVIL" },
      }),
    ).toBe(false);

    await storeA.bindTurnFromDelivery({
      adapterState: { count: 0, room: "" },
      deliveryId: "d_1",
      sessionId,
      turnId: "turn_1",
    });

    expect(
      await storeB.stageDelivery(sessionId, "d_1", {
        auth: BOB,
        statePatch: { room: "C_REPLAY" },
      }),
    ).toBe(false);

    const resolvedOnB = await storeB.resolveTurnContext({
      defaultState: { count: 0, room: "" },
      fallbackAdapterState: { count: 0, room: "" },
      progress: false,
      sessionId,
      turnId: "turn_1",
    });
    expect(resolvedOnB.bound).toBe(true);
    expect(resolvedOnB.auth).toEqual(ALICE);
    expect(resolvedOnB.state).toEqual({ count: 0, room: "C1" });

    resolvedOnB.state.count = 1;
    await storeB.settleTurn({
      isLatestTurn: true,
      sessionId,
      state: resolvedOnB.state,
      turnId: "turn_1",
    });

    const persistedAfterSettle = parseChannelRouteRecord(
      (await rawStorage.get(key))!.value,
      sessionId,
      "chat",
    )!;
    expect(Object.keys(persistedAfterSettle.turns)).toEqual([]);
    expect(Object.keys(persistedAfterSettle.deliveries)).toEqual([]);
    expect(persistedAfterSettle.sessionState).toEqual({ count: 1, room: "C1" });
    expect(persistedAfterSettle.sessionAuth).toEqual(ALICE);

    for (let i = 0; i < MAX_PERSISTED_DELIVERIES + 10; i += 1) {
      await storeA.stageDelivery(sessionId, `pending_${i}`, { statePatch: { idx: i } });
    }
    const afterPendingFlood = parseChannelRouteRecord(
      (await rawStorage.get(key))!.value,
      sessionId,
      "chat",
    )!;
    expect(Object.keys(afterPendingFlood.deliveries)).toHaveLength(MAX_PERSISTED_DELIVERIES);

    for (let i = 0; i < MAX_PERSISTED_TURNS + 8; i += 1) {
      const dId = `turn_d_${i}`;
      await storeA.stageDelivery(sessionId, dId, { auth: ALICE, statePatch: { idx: i } });
      await storeA.bindTurnFromDelivery({
        adapterState: {},
        deliveryId: dId,
        sessionId,
        turnId: `unsettled_${i}`,
      });
    }
    const afterTurnFlood = parseChannelRouteRecord(
      (await rawStorage.get(key))!.value,
      sessionId,
      "chat",
    )!;
    expect(Object.keys(afterTurnFlood.turns)).toHaveLength(MAX_PERSISTED_TURNS);

    for (let i = 0; i < MAX_CONSUMED_DELIVERIES + 20; i += 1) {
      const dId = `consumed_${i}`;
      await storeA.stageDelivery(sessionId, dId, { statePatch: {} });
      await storeA.consumeDelivery(sessionId, dId);
    }
    const afterConsumedFlood = parseChannelRouteRecord(
      (await rawStorage.get(key))!.value,
      sessionId,
      "chat",
    )!;
    expect(afterConsumedFlood.consumedDeliveryIds).toHaveLength(MAX_CONSUMED_DELIVERIES);
  });

  it("retries concurrent CAS conflicts cleanly and fails closed on decryption errors", async () => {
    const inner = createMemoryStorage();
    const secret = new Uint8Array(32).fill(9);
    const enc = encryptedStorage(inner, { secret });

    let injectedConflict = false;
    const racingStorage: SessionStorage = {
      async cas(key, expectedVersion, value) {
        if (!injectedConflict && expectedVersion !== null) {
          injectedConflict = true;
          const workerB = createChannelRouteStore(enc, "chat");
          await workerB.stageDelivery("s_race", "d_bob", {
            auth: BOB,
            statePatch: { from: "bob" },
          });
        }
        return enc.cas(key, expectedVersion, value);
      },
      delete: (key) => enc.delete(key),
      get: (key) => enc.get(key),
      list: (prefix) => enc.list(prefix),
    };

    const storeA = createChannelRouteStore(racingStorage, "chat");
    await storeA.stageDelivery("s_race", "d_alice", {
      auth: ALICE,
      statePatch: { count: 0 },
    });
    await storeA.bindTurnFromDelivery({
      adapterState: { count: 0 },
      deliveryId: "d_alice",
      sessionId: "s_race",
      turnId: "turn_1",
    });

    const ctx = await storeA.resolveTurnContext({
      defaultState: { count: 0 },
      fallbackAdapterState: { count: 0 },
      progress: false,
      sessionId: "s_race",
      turnId: "turn_1",
    });
    ctx.state.count = 42;
    await storeA.persistTurnState({
      isLatestTurn: true,
      sessionId: "s_race",
      state: ctx.state,
      turnId: "turn_1",
    });

    expect(injectedConflict).toBe(true);
    const key = channelRouteStorageKey("s_race", "chat");
    const rawCiphertext = (await inner.get(key))!.value;
    expect(rawCiphertext.startsWith("enc1:")).toBe(true);
    expect(rawCiphertext).not.toContain("alice");
    expect(rawCiphertext).not.toContain("bob");

    const storeB = createChannelRouteStore(enc, "chat");
    const turnOnB = await storeB.resolveTurnContext({
      defaultState: { count: 0 },
      fallbackAdapterState: { count: 0 },
      progress: false,
      sessionId: "s_race",
      turnId: "turn_1",
    });
    expect(turnOnB.bound).toBe(true);
    expect(turnOnB.auth).toEqual(ALICE);
    expect(turnOnB.state).toEqual({ count: 42 });
    expect(await storeB.hasDelivery("s_race", "d_bob")).toBe(true);

    const wrongKeyStore = createChannelRouteStore(
      encryptedStorage(inner, { secret: new Uint8Array(32).fill(1) }),
      "chat",
    );
    const failedRead = await wrongKeyStore.resolveTurnContext({
      defaultState: { count: 0 },
      fallbackAdapterState: { count: 0 },
      progress: false,
      sessionId: "s_race",
      turnId: "turn_1",
    });
    expect(failedRead).toEqual({
      auth: null,
      bound: false,
      state: { count: 0 },
    });
  });

  it("keeps read and write bounds aligned for 2200-node and max-depth states without self-poisoning", async () => {
    const rawStorage = createMemoryStorage();
    const storeA = createChannelRouteStore(rawStorage, "chat");
    const storeB = createChannelRouteStore(rawStorage, "chat");

    const largeItems = Array.from({ length: 2200 }, (_, i) => i);
    expect(
      await storeA.stageDelivery("s_bounds", "d_big", {
        auth: ALICE,
        statePatch: { items: largeItems },
      }),
    ).toBe(true);
    await storeA.bindTurnFromDelivery({
      adapterState: {},
      deliveryId: "d_big",
      sessionId: "s_bounds",
      turnId: "t_big",
    });
    const resolvedBig = await storeB.resolveTurnContext({
      defaultState: {},
      fallbackAdapterState: {},
      progress: false,
      sessionId: "s_bounds",
      turnId: "t_big",
    });
    expect(resolvedBig.bound).toBe(true);
    expect(resolvedBig.auth).toEqual(ALICE);
    expect((resolvedBig.state.items as number[]).length).toBe(2200);

    let nested: Record<string, unknown> = { leaf: "ok" };
    for (let d = 1; d < MAX_CHANNEL_STATE_DEPTH; d += 1) {
      nested = { child: nested };
    }
    expect(
      await storeA.stageDelivery("s_depth", "d_deep", {
        auth: ALICE,
        statePatch: nested,
      }),
    ).toBe(true);
    await storeA.bindTurnFromDelivery({
      adapterState: {},
      deliveryId: "d_deep",
      sessionId: "s_depth",
      turnId: "t_deep",
    });
    const resolvedDeep = await storeB.resolveTurnContext({
      defaultState: {},
      fallbackAdapterState: {},
      progress: false,
      sessionId: "s_depth",
      turnId: "t_deep",
    });
    expect(resolvedDeep.bound).toBe(true);
    expect(resolvedDeep.auth).toEqual(ALICE);
  });

  it("prevents stale settled-turn flushes, lagging settles, transient read failures, and future schema versions from clobbering durable state", async () => {
    const rawStorage = createMemoryStorage();
    let failNextGet = false;
    const flakyStorage: SessionStorage = {
      cas: (k, v, val) => rawStorage.cas(k, v, val),
      delete: (k) => rawStorage.delete(k),
      async get(k) {
        if (failNextGet) {
          failNextGet = false;
          throw new Error("transient read timeout");
        }
        return rawStorage.get(k);
      },
      list: (p) => rawStorage.list(p),
    };

    const workerA = createChannelRouteStore(flakyStorage, "chat");
    const workerB = createChannelRouteStore(rawStorage, "chat");

    await workerA.stageDelivery("s_race_latest", "d1", { auth: ALICE, statePatch: { turn: 1 } });
    await workerA.bindTurnFromDelivery({
      adapterState: {},
      deliveryId: "d1",
      sessionId: "s_race_latest",
      turnId: "t1",
    });
    await workerA.settleTurn({
      isLatestTurn: true,
      sessionId: "s_race_latest",
      state: { turn: 1 },
      turnId: "t1",
    });

    await workerB.stageDelivery("s_race_latest", "d2", { auth: BOB, statePatch: { turn: 2 } });
    await workerB.bindTurnFromDelivery({
      adapterState: {},
      deliveryId: "d2",
      sessionId: "s_race_latest",
      turnId: "t2",
    });

    await workerA.persistTurnState({
      isLatestTurn: true,
      sessionId: "s_race_latest",
      settled: true,
      state: { staleFromWaitUntil: true, turn: 1 },
      turnId: "t1",
    });
    await workerA.persistTurnState({
      expectedLatestTurnId: "t1",
      isLatestTurn: true,
      sessionId: "s_race_latest",
      state: { staleSessionScopedFlush: true, turn: 1 },
      turnId: undefined,
    });
    await workerA.settleTurn({
      isLatestTurn: true,
      sessionId: "s_race_latest",
      state: { staleFromLaggingSettle: true, turn: 1 },
      turnId: "t1",
    });

    expect(await workerB.readSession("s_race_latest")).toEqual({
      auth: BOB,
      state: { turn: 2 },
    });

    failNextGet = true;
    const failedSessionRead = await workerA.resolveTurnContext({
      defaultState: { fallback: true },
      fallbackAdapterState: { fallback: true },
      progress: false,
      sessionId: "s_race_latest",
      turnId: undefined,
    });
    expect(failedSessionRead).toEqual({
      auth: null,
      bound: false,
      state: { fallback: true },
    });
    expect(await workerB.readSession("s_race_latest")).toEqual({
      auth: BOB,
      state: { turn: 2 },
    });

    const futureKey = channelRouteStorageKey("s_future", "chat");
    const futurePayload = JSON.stringify({
      channel: "chat",
      consumedDeliveryIds: [],
      deliveries: {},
      sessionId: "s_future",
      sessionState: { version: 2 },
      turns: {},
      v: 2,
    });
    await rawStorage.cas(futureKey, null, futurePayload);
    expect(
      await workerB.resolveTurnContext({
        defaultState: {},
        fallbackAdapterState: {},
        progress: false,
        sessionId: "s_future",
        turnId: undefined,
      }),
    ).toEqual({ auth: null, bound: false, state: {} });
    expect(
      await workerB.stageDelivery("s_future", "d_new", { statePatch: { overwrite: true } }),
    ).toBe(false);
    expect((await rawStorage.get(futureKey))?.value).toBe(futurePayload);
  });

  it("reconciles settled prefix history with one storage read and zero CAS writes even past MAX_CONSUMED_DELIVERIES", async () => {
    const rawStorage = createMemoryStorage();
    let gets = 0;
    let casCalls = 0;
    const countingStorage: SessionStorage = {
      cas(k, v, val) {
        casCalls += 1;
        return rawStorage.cas(k, v, val);
      },
      delete: (k) => rawStorage.delete(k),
      get(k) {
        gets += 1;
        return rawStorage.get(k);
      },
      list: (p) => rawStorage.list(p),
    };

    const store = createChannelRouteStore(countingStorage, "chat");
    await store.stageDelivery("s_prefix", "d_latest", { auth: ALICE, statePatch: { count: 1 } });
    await store.bindTurnFromDelivery({
      adapterState: {},
      deliveryId: "d_latest",
      sessionId: "s_prefix",
      turnId: "t_latest",
    });
    await store.settleTurn({
      isLatestTurn: true,
      sessionId: "s_prefix",
      state: { count: 1 },
      turnId: "t_latest",
    });

    const actions = Array.from({ length: MAX_CONSUMED_DELIVERIES + 40 }, (_, i) => ({
      deliveryId: `d_old_${i}`,
      kind: "consume" as const,
    }));
    gets = 0;
    casCalls = 0;
    const freshWorker = createChannelRouteStore(countingStorage, "chat");
    await freshWorker.reconcilePrefix({
      actions,
      adapterState: {},
      latestTurnId: "t_latest",
      sessionId: "s_prefix",
    });
    expect(gets).toBe(1);
    expect(casCalls).toBe(0);

    await store.stageDelivery("s_prefix", "d_turn2", {
      auth: BOB,
      statePatch: { count: 2 },
    });
    await freshWorker.reconcilePrefix({
      actions: [
        { deliveryId: "d_turn2", kind: "bind", turnId: "t_2", turnLine: 5 },
        { kind: "settle", turnId: "t_2" },
      ],
      adapterState: {},
      latestTurnId: "t_2",
      sessionId: "s_prefix",
    });
    expect(await freshWorker.readSession("s_prefix")).toEqual({
      auth: BOB,
      state: { count: 2 },
    });

    await store.stageDelivery("s_prefix", "d_stale_t1", {
      auth: ALICE,
      statePatch: { count: 999 },
    });
    await freshWorker.bindTurnFromDelivery({
      adapterState: {},
      deliveryId: "d_stale_t1",
      sessionId: "s_prefix",
      turnId: "t_1_stale",
      turnLine: 1,
    });
    expect(await freshWorker.readSession("s_prefix")).toEqual({
      auth: BOB,
      state: { count: 2 },
    });
  });
});
