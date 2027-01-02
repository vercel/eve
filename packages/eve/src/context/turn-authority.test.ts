import { describe, expect, it } from "vitest";

import { ContextContainer } from "#context/container.js";
import { ContextKey } from "#context/key.js";
import { AuthKey, InitiatorAuthKey, SteeredByKey, TurnDeliveryIdsKey } from "#context/keys.js";
import { serializeContext } from "#execution/session/serialize-context.js";
import {
  buildSessionValue,
  clearTurnSteeredBy,
  isTurnSteered,
  readTurnAuthority,
  runWithDetachedAuthSnapshot,
  sessionAuthSummary,
} from "#context/turn-authority.js";
import {
  appendSerializedTurnDeliveryIds,
  appendTurnDeliveryIds,
  copySerializedTurnAuthority,
  replaceTurnDeliveryIds,
  setTurnInitiatorIfUnset,
  setTurnSteeredBy,
} from "#context/turn-authority-host.js";

import type { SessionAuthContext } from "#channel/types.js";

const alice: SessionAuthContext = {
  attributes: {},
  authenticator: "test",
  principalId: "alice",
  principalType: "human",
};
const bob: SessionAuthContext = {
  attributes: {},
  authenticator: "test",
  principalId: "bob",
  principalType: "human",
};

describe("TurnAuthority", () => {
  it("reads, mutates, and summarizes turn authority consistently", () => {
    const ctx = new ContextContainer();
    expect(isTurnSteered(ctx)).toBe(false);
    expect(readTurnAuthority(ctx)).toEqual({
      current: null,
      deliveryIds: [],
      initiator: null,
      steeredBy: [],
    });

    ctx.set(AuthKey, alice);
    ctx.set(InitiatorAuthKey, alice);
    setTurnSteeredBy(ctx, [bob]);
    expect(isTurnSteered(ctx)).toBe(true);
    expect(sessionAuthSummary(ctx)).toEqual({
      current: alice,
      initiator: alice,
      steeredBy: [bob],
    });

    setTurnInitiatorIfUnset(ctx, bob);
    expect(ctx.get(InitiatorAuthKey)).toEqual(alice);

    appendTurnDeliveryIds(ctx, ["d1", "d2"]);
    appendTurnDeliveryIds(ctx, ["d2", "d3"]);
    expect(ctx.get(TurnDeliveryIdsKey)).toEqual(["d1", "d2", "d3"]);

    replaceTurnDeliveryIds(ctx, ["d4"]);
    expect(ctx.get(TurnDeliveryIdsKey)).toEqual(["d4"]);

    clearTurnSteeredBy(ctx);
    expect(isTurnSteered(ctx)).toBe(false);
    expect(sessionAuthSummary(ctx)).toEqual({ current: alice, initiator: alice });

    setTurnSteeredBy(ctx, []);
    expect(ctx.has(SteeredByKey)).toBe(false);
  });

  it("preserves explicit null InitiatorAuthKey when fallbackInitiatorToCurrent is enabled and omits undefined lineage in buildSessionValue", () => {
    const unsetCtx = new ContextContainer();
    unsetCtx.set(AuthKey, alice);
    expect(sessionAuthSummary(unsetCtx, { fallbackInitiatorToCurrent: true })).toEqual({
      current: alice,
      initiator: alice,
    });

    const explicitNullCtx = new ContextContainer();
    explicitNullCtx.set(AuthKey, alice);
    explicitNullCtx.set(InitiatorAuthKey, null);
    expect(sessionAuthSummary(explicitNullCtx, { fallbackInitiatorToCurrent: true })).toEqual({
      current: alice,
      initiator: null,
    });

    const session = buildSessionValue(explicitNullCtx, {
      metadata: { tier: "pro" },
      sequence: 0,
      sessionId: "sess-1",
      turnId: "turn_0",
    });
    expect("parent" in session).toBe(false);
    expect("predecessor" in session).toBe(false);
    expect(session).toEqual({
      auth: { current: alice, initiator: null },
      sessionId: "sess-1",
      turn: { id: "turn_0", metadata: { tier: "pro" }, sequence: 0 },
    });
  });

  it("copies and updates serialized checkpoint authority without dropping or leaking steeredBy", () => {
    const sourceCtx = new ContextContainer();
    sourceCtx.set(AuthKey, alice);
    setTurnSteeredBy(sourceCtx, [bob]);
    appendTurnDeliveryIds(sourceCtx, ["d1"]);
    const source = serializeContext(sourceCtx);

    const targetCtx = new ContextContainer();
    targetCtx.set(AuthKey, bob);
    const copied = copySerializedTurnAuthority(serializeContext(targetCtx), source);
    expect(copied[AuthKey.name]).toEqual(alice);
    expect(copied[SteeredByKey.name]).toEqual([bob]);
    expect(copied[TurnDeliveryIdsKey.name]).toEqual(["d1"]);

    appendSerializedTurnDeliveryIds(copied, ["d1", "d2"]);
    expect(copied[TurnDeliveryIdsKey.name]).toEqual(["d1", "d2"]);

    clearTurnSteeredBy(sourceCtx);
    const cleared = copySerializedTurnAuthority(copied, serializeContext(sourceCtx));
    expect(SteeredByKey.name in cleared).toBe(false);
  });

  it("isolates connection authorization resolver, token, and in-flight caches in detached auth scopes (security 1385)", async () => {
    const resolversKey = new ContextKey<Map<string, string>>(
      "eve.connectionAuthorizationResolvers",
      { persistence: "virtual" },
    );
    const tokensKey = new ContextKey<Record<string, string>>("eve.connectionAuthorizationTokens", {
      persistence: "virtual",
    });
    const inFlightKey = new ContextKey<Map<string, string>>(
      "eve.connectionAuthorizationInFlightTokens",
      { persistence: "virtual" },
    );
    const sharedKey = new ContextKey<string>("eve.test.sharedNonCredential");

    const parent = new ContextContainer();
    parent.set(AuthKey, alice);
    parent.set(sharedKey, "shared-ok");
    parent.setVirtualContext(resolversKey, new Map([["conn", "alice-provider"]]));
    parent.set(tokensKey, { conn: "alice-token" });
    parent.setVirtualContext(inFlightKey, new Map([["conn", "alice-inflight"]]));

    await runWithDetachedAuthSnapshot(
      parent,
      { current: { ...bob }, initiator: { ...bob } } as never,
      async (scoped) => {
        expect(scoped).toBeDefined();
        expect(scoped!.get(AuthKey)).toEqual(bob);
        expect(scoped!.get(sharedKey)).toBe("shared-ok");
        expect(scoped!.get(resolversKey)).toBeUndefined();
        expect(scoped!.get(tokensKey)).toBeUndefined();
        expect(scoped!.get(inFlightKey)).toBeUndefined();
        expect(scoped!.has(resolversKey)).toBe(false);
        expect(scoped!.has(tokensKey)).toBe(false);
        expect(scoped!.has(inFlightKey)).toBe(false);

        scoped!.setVirtualContext(resolversKey, new Map([["conn", "bob-provider"]]));
        scoped!.set(tokensKey, { conn: "bob-token" });
        scoped!.setVirtualContext(inFlightKey, new Map([["conn", "bob-inflight"]]));

        expect(scoped!.get(resolversKey)?.get("conn")).toBe("bob-provider");
        expect(scoped!.get(tokensKey)).toEqual({ conn: "bob-token" });
        expect(scoped!.get(inFlightKey)?.get("conn")).toBe("bob-inflight");
      },
    );

    expect(parent.get(AuthKey)).toEqual(alice);
    expect(parent.get(resolversKey)?.get("conn")).toBe("alice-provider");
    expect(parent.get(tokensKey)).toEqual({ conn: "alice-token" });
    expect(parent.get(inFlightKey)?.get("conn")).toBe("alice-inflight");
  });

  it("yields scoped SessionKey and credential cache keys in entries() even when absent on parent", async () => {
    const tokensKey = new ContextKey<Record<string, string>>("eve.connectionAuthorizationTokens", {
      persistence: "virtual",
    });
    const parent = new ContextContainer();
    parent.set(AuthKey, alice);

    await runWithDetachedAuthSnapshot(
      parent,
      { current: { ...bob }, initiator: { ...bob } } as never,
      async (scoped) => {
        scoped!.set(tokensKey, { linear: "bob-tok" });
        const names = [...scoped!.entries()].map(([key]) => key.name);
        expect(names).toContain(tokensKey.name);
        expect(names).toContain(AuthKey.name);
      },
    );
  });
});
