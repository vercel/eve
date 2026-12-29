import { describe, expect, it } from "vitest";

import { ContextContainer } from "#context/container.js";
import { ContextKey } from "#context/key.js";
import { AuthKey, InitiatorAuthKey, SteeredByKey, TurnDeliveryIdsKey } from "#context/keys.js";
import {
  clearTurnSteeredBy,
  isTurnSteered,
  readTurnAuthority,
  runWithDetachedAuthSnapshot,
  sessionAuthSummary,
} from "#context/turn-authority.js";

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
    ctx.set(SteeredByKey, [bob]);
    ctx.set(TurnDeliveryIdsKey, ["d1", "d2"]);
    expect(isTurnSteered(ctx)).toBe(true);
    expect(sessionAuthSummary(ctx)).toEqual({
      current: alice,
      initiator: alice,
      steeredBy: [bob],
    });
    expect(readTurnAuthority(ctx)).toEqual({
      current: alice,
      deliveryIds: ["d1", "d2"],
      initiator: alice,
      steeredBy: [bob],
    });

    clearTurnSteeredBy(ctx);
    expect(isTurnSteered(ctx)).toBe(false);
    expect(sessionAuthSummary(ctx)).toEqual({ current: alice, initiator: alice });
  });

  it("isolates connection authorization resolver, token, and in-flight caches in detached auth scopes (security 1385)", async () => {
    const resolversKey = new ContextKey<Map<string, string>>(
      "eve.connectionAuthorizationResolvers",
    );
    const tokensKey = new ContextKey<Record<string, string>>("eve.connectionAuthorizationTokens");
    const inFlightKey = new ContextKey<Map<string, string>>(
      "eve.connectionAuthorizationInFlightTokens",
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
    const tokensKey = new ContextKey<Record<string, string>>("eve.connectionAuthorizationTokens");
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
