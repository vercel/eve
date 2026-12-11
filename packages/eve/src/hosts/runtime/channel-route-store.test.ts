import { describe, expect, it } from "vitest";

import { createMemoryStorage, type SessionStorage } from "#hosts/fenced/storage.js";
import {
  CHANNEL_ROUTE_RECORD_VERSION,
  channelRouteStorageKey,
  createChannelRouteStore,
  MAX_CHANNEL_RECORD_BYTES,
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
      isPrefixReplay: false,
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
        isPrefixReplay: false,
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
      isPrefixReplay: false,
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
      bound: ctx.bound,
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
});
