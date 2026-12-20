import { describe, expect, it } from "vitest";

import { ContextContainer } from "#context/container.js";
import { AuthKey, InitiatorAuthKey, SteeredByKey, TurnDeliveryIdsKey } from "#context/keys.js";
import { serializeContext } from "#execution/session/serialize-context.js";
import {
  clearTurnSteeredBy,
  isTurnSteered,
  readTurnAuthority,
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
});
